// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation RFC 7932 Brotli Decompressor for bare-metal x86-64 & WASM.
// Supports uncompressed meta-blocks, LZ77 + Huffman prefix codes, block-type switching,
// context maps (LSB6/MSB6/UTF8/Signed + distance), and distance ring buffer.

const BR_CL_ORDER_0: i32 = 1;
// Code length code order: 1, 2, 3, 4, 0, 5, 17, 6, 16, 7, 8, 9, 10, 11, 12, 13, 14, 15
function brClOrder(i: i32): i32 {
  if (i == 0) return 1;
  if (i == 1) return 2;
  if (i == 2) return 3;
  if (i == 3) return 4;
  if (i == 4) return 0;
  if (i == 5) return 5;
  if (i == 6) return 17;
  if (i == 7) return 6;
  if (i == 8) return 16;
  if (i == 9) return 7;
  if (i == 10) return 8;
  if (i == 11) return 9;
  if (i == 12) return 10;
  if (i == 13) return 11;
  if (i == 14) return 12;
  if (i == 15) return 13;
  if (i == 16) return 14;
  return 15;
}

// Bit reader state stored in scratch[0..15]:
//   [0..3]  bytePos (i32)
//   [4..7]  bitBuf (i32)
//   [8..11] bitCnt (i32)
//   [12..15] srcLen (i32)

function brInitReader(st: usize, srcLen: i32): void {
  store<i32>(st, 0);
  store<i32>(st + 4, 0);
  store<i32>(st + 8, 0);
  store<i32>(st + 12, srcLen);
}

function brReadBits(src: usize, st: usize, n: i32): i32 {
  if (n == 0) return 0;
  let pos: i32 = load<i32>(st);
  let buf: i32 = load<i32>(st + 4);
  let cnt: i32 = load<i32>(st + 8);
  let srcLen: i32 = load<i32>(st + 12);
  while (cnt < n) {
    let b: i32 = 0;
    if (pos < srcLen) {
      b = load<u8>(src + (pos as usize)) as i32;
      pos = pos + 1;
    }
    buf = buf | (b << cnt);
    cnt = cnt + 8;
  }
  let res: i32 = buf & ((1 << n) - 1);
  buf = (buf >> n) & ((1 << (cnt - n)) - 1);
  cnt = cnt - n;
  store<i32>(st, pos);
  store<i32>(st + 4, buf);
  store<i32>(st + 8, cnt);
  return res;
}

function brAlignByte(st: usize): void {
  let buf: i32 = load<i32>(st + 4);
  let cnt: i32 = load<i32>(st + 8);
  let drop: i32 = cnt & 7;
  if (drop > 0) {
    buf = (buf >> drop) & ((1 << (cnt - drop)) - 1);
    cnt = cnt - drop;
  }
  // Rewind whole unused bytes back into bytePos
  let pos: i32 = load<i32>(st);
  while (cnt >= 8) {
    pos = pos - 1;
    cnt = cnt - 8;
  }
  store<i32>(st, pos);
  store<i32>(st + 4, 0);
  store<i32>(st + 8, 0);
}

function brReadWBits(src: usize, st: usize): i32 {
  if (brReadBits(src, st, 1) == 0) return 16;
  let n: i32 = brReadBits(src, st, 3);
  if (n != 0) return 17 + n;
  n = brReadBits(src, st, 3);
  if (n != 0) return 8 + n;
  return 17;
}

function brReadVarLen256(src: usize, st: usize): i32 {
  if (brReadBits(src, st, 1) != 0) {
    let nbits: i32 = brReadBits(src, st, 3);
    if (nbits == 0) return 2;
    return brReadBits(src, st, nbits) + (1 << nbits) + 1;
  }
  return 1;
}

// Canonical Huffman table in `tbl` (max 15 bits):
//   tbl[0..15]  = counts[0..15] (i32)
//   tbl[16..31] = offsets[0..15] (i32)
//   tbl[32..]   = symbols[0..numSyms-1] (i32)
// Total size per table for <= 704 syms: (32 + 704) * 4 = 2944 bytes. We allocate 3072 bytes per table.
function brBuildHuffman(lens: usize, numSyms: i32, tbl: usize): void {
  for (let i: i32 = 0; i < 16; i++) {
    store<i32>(tbl + ((i * 4) as usize), 0);
  }
  for (let s: i32 = 0; s < numSyms; s++) {
    let l: i32 = load<i32>(lens + ((s * 4) as usize));
    if (l > 0 && l < 16) {
      let cOff: usize = tbl + ((l * 4) as usize);
      store<i32>(cOff, load<i32>(cOff) + 1);
    }
  }
  let off: i32 = 0;
  for (let i: i32 = 1; i < 16; i++) {
    store<i32>(tbl + (((16 + i) * 4) as usize), off);
    off = off + load<i32>(tbl + ((i * 4) as usize));
  }
  for (let s: i32 = 0; s < numSyms; s++) {
    let l: i32 = load<i32>(lens + ((s * 4) as usize));
    if (l > 0 && l < 16) {
      let oOff: usize = tbl + (((16 + l) * 4) as usize);
      let idx: i32 = load<i32>(oOff);
      store<i32>(oOff, idx + 1);
      store<i32>(tbl + (((32 + idx) * 4) as usize), s);
    }
  }
}

function brDecodeSym(src: usize, st: usize, tbl: usize): i32 {
  let code: i32 = 0;
  let first: i32 = 0;
  let index: i32 = 0;
  for (let len: i32 = 1; len <= 15; len++) {
    code = code | brReadBits(src, st, 1);
    let count: i32 = load<i32>(tbl + ((len * 4) as usize));
    if (code - count < first) {
      return load<i32>(tbl + (((32 + index + (code - first)) * 4) as usize));
    }
    index = index + count;
    first = (first + count) << 1;
    code = code << 1;
  }
  return 0;
}

// Read a Brotli prefix code for alphabet size `alphaSize` into Huffman table `tbl`.
// `tmpScratch` needs at least (alphaSize * 4 + 256) bytes.
function brReadPrefixCode(src: usize, st: usize, alphaSize: i32, tbl: usize, tmpScratch: usize): i32 {
  let lens: usize = tmpScratch;
  for (let i: i32 = 0; i < alphaSize; i++) {
    store<i32>(lens + ((i * 4) as usize), 0);
  }
  let hskip: i32 = brReadBits(src, st, 2);
  let alphaBits: i32 = 0;
  let t: i32 = alphaSize - 1;
  while (t > 0) {
    alphaBits = alphaBits + 1;
    t = t >> 1;
  }

  if (hskip == 1) {
    // Simple prefix code
    let numSyms: i32 = brReadBits(src, st, 2) + 1;
    let s0: i32 = brReadBits(src, st, alphaBits);
    let s1: i32 = 0;
    let s2: i32 = 0;
    let s3: i32 = 0;
    if (numSyms >= 2) s1 = brReadBits(src, st, alphaBits);
    if (numSyms >= 3) s2 = brReadBits(src, st, alphaBits);
    if (numSyms >= 4) s3 = brReadBits(src, st, alphaBits);
    if (numSyms == 1) {
      // Zero-bit code: store 15-bit dummy? No, mark tbl[0] = -1, tbl[1] = s0
      store<i32>(tbl, -1);
      store<i32>(tbl + 4, s0);
      return 0;
    }
    if (numSyms == 2) {
      store<i32>(lens + ((s0 * 4) as usize), 1);
      store<i32>(lens + ((s1 * 4) as usize), 1);
    } else if (numSyms == 3) {
      store<i32>(lens + ((s0 * 4) as usize), 1);
      store<i32>(lens + ((s1 * 4) as usize), 2);
      store<i32>(lens + ((s2 * 4) as usize), 2);
    } else {
      let treeSel: i32 = brReadBits(src, st, 1);
      if (treeSel == 0) {
        store<i32>(lens + ((s0 * 4) as usize), 2);
        store<i32>(lens + ((s1 * 4) as usize), 2);
        store<i32>(lens + ((s2 * 4) as usize), 2);
        store<i32>(lens + ((s3 * 4) as usize), 2);
      } else {
        store<i32>(lens + ((s0 * 4) as usize), 1);
        store<i32>(lens + ((s1 * 4) as usize), 2);
        store<i32>(lens + ((s2 * 4) as usize), 3);
        store<i32>(lens + ((s3 * 4) as usize), 3);
      }
    }
    brBuildHuffman(lens, alphaSize, tbl);
    return 0;
  }

  // Complex prefix code
  let clLens: usize = tmpScratch + ((alphaSize * 4) as usize);
  let clTbl: usize = clLens + 128; // 18 * 4 = 72 bytes -> 128 bytes
  for (let i: i32 = 0; i < 18; i++) {
    store<i32>(clLens + ((i * 4) as usize), 0);
  }
  let space: i32 = 32;
  let numCodes: i32 = 0;
  for (let i: i32 = hskip; i < 18 && space > 0; i++) {
    let sym: i32 = brClOrder(i);
    // Read 1..5 bit fixed code length code (RFC 7932 Section 3.5)
    let p: i32 = brReadBits(src, st, 2);
    let cl: i32 = 0;
    if (p == 0) cl = 0;
    else if (p == 1) cl = 4;
    else if (p == 2) cl = 3;
    else {
      let p2: i32 = brReadBits(src, st, 1);
      if (p2 == 0) cl = 2;
      else {
        let p3: i32 = brReadBits(src, st, 1);
        if (p3 == 0) cl = 1;
        else cl = 5;
      }
    }
    store<i32>(clLens + ((sym * 4) as usize), cl);
    if (cl != 0) {
      space = space - (32 >> cl);
      numCodes = numCodes + 1;
    }
  }
  if (numCodes == 1) {
    // Only 1 non-zero code length symbol
    let singleClSym: i32 = 0;
    for (let i: i32 = 0; i < 18; i++) {
      if (load<i32>(clLens + ((i * 4) as usize)) != 0) singleClSym = i;
    }
    store<i32>(clTbl, -1);
    store<i32>(clTbl + 4, singleClSym);
  } else {
    brBuildHuffman(clLens, 18, clTbl);
  }

  let symIdx: i32 = 0;
  let prevLen: i32 = 8;
  let repeat: i32 = 0;
  let repeatCodeLen: i32 = 0;
  space = 32768;
  while (symIdx < alphaSize && space > 0) {
    let code: i32 = 0;
    if (load<i32>(clTbl) == -1) code = load<i32>(clTbl + 4);
    else code = brDecodeSym(src, st, clTbl);
    if (code < 16) {
      repeat = 0;
      store<i32>(lens + ((symIdx * 4) as usize), code);
      symIdx = symIdx + 1;
      if (code != 0) {
        prevLen = code;
        space = space - (32768 >> code);
      }
    } else {
      let extraBits: i32 = code - 14; // 16 -> 2 bits, 17 -> 3 bits
      let newLen: i32 = 0;
      if (code == 16) newLen = prevLen;
      if (repeatCodeLen != newLen) {
        repeat = 0;
        repeatCodeLen = newLen;
      }
      let oldRepeat: i32 = repeat;
      if (repeat > 0) {
        repeat = (repeat - 2) << extraBits;
      }
      repeat = repeat + brReadBits(src, st, extraBits) + 3;
      let delta: i32 = repeat - oldRepeat;
      for (let r: i32 = 0; r < delta && symIdx < alphaSize; r++) {
        store<i32>(lens + ((symIdx * 4) as usize), repeatCodeLen);
        symIdx = symIdx + 1;
        if (repeatCodeLen != 0) {
          space = space - (32768 >> repeatCodeLen);
        }
      }
    }
  }
  brBuildHuffman(lens, alphaSize, tbl);
  return 0;
}

function brDecodeFast(src: usize, st: usize, tbl: usize): i32 {
  if (load<i32>(tbl) == -1) return load<i32>(tbl + 4);
  return brDecodeSym(src, st, tbl);
}

// Read Brotli block length code (RFC 7932 Section 6)
function brReadBlockLen(src: usize, st: usize, tbl: usize): i32 {
  let code: i32 = brDecodeFast(src, st, tbl);
  let base: i32 = 1;
  let extra: i32 = 2;
  if (code == 0) { base = 1; extra = 2; }
  else if (code == 1) { base = 5; extra = 2; }
  else if (code == 2) { base = 9; extra = 2; }
  else if (code == 3) { base = 13; extra = 2; }
  else if (code == 4) { base = 17; extra = 3; }
  else if (code == 5) { base = 25; extra = 3; }
  else if (code == 6) { base = 33; extra = 3; }
  else if (code == 7) { base = 41; extra = 3; }
  else if (code == 8) { base = 49; extra = 4; }
  else if (code == 9) { base = 65; extra = 4; }
  else if (code == 10) { base = 81; extra = 4; }
  else if (code == 11) { base = 97; extra = 4; }
  else if (code == 12) { base = 113; extra = 5; }
  else if (code == 13) { base = 145; extra = 5; }
  else if (code == 14) { base = 177; extra = 5; }
  else if (code == 15) { base = 209; extra = 5; }
  else if (code == 16) { base = 241; extra = 6; }
  else if (code == 17) { base = 305; extra = 6; }
  else if (code == 18) { base = 369; extra = 7; }
  else if (code == 19) { base = 497; extra = 8; }
  else if (code == 20) { base = 753; extra = 9; }
  else if (code == 21) { base = 1265; extra = 10; }
  else if (code == 22) { base = 2289; extra = 11; }
  else if (code == 23) { base = 4337; extra = 12; }
  else if (code == 24) { base = 8433; extra = 13; }
  else { base = 16625; extra = 24; }
  return base + brReadBits(src, st, extra);
}

// Read Brotli context map (RFC 7932 Section 7.3)
function brReadContextMap(src: usize, st: usize, cmap: usize, mapSize: i32, numTrees: i32, tmpScratch: usize): void {
  if (numTrees <= 1) {
    for (let i: i32 = 0; i < mapSize; i++) store<u8>(cmap + (i as usize), 0);
    return;
  }
  let rleMax: i32 = 0;
  if (brReadBits(src, st, 1) != 0) {
    rleMax = brReadBits(src, st, 4) + 1;
  }
  let tbl: usize = tmpScratch;
  brReadPrefixCode(src, st, numTrees + rleMax, tbl, tbl + 3072);
  let i: i32 = 0;
  while (i < mapSize) {
    let sym: i32 = brDecodeFast(src, st, tbl);
    if (sym == 0) {
      store<u8>(cmap + (i as usize), 0);
      i = i + 1;
    } else if (sym <= rleMax) {
      let run: i32 = (1 << sym) + brReadBits(src, st, sym);
      for (let r: i32 = 0; r < run && i < mapSize; r++) {
        store<u8>(cmap + (i as usize), 0);
        i = i + 1;
      }
    } else {
      store<u8>(cmap + (i as usize), (sym - rleMax) as u8);
      i = i + 1;
    }
  }
  if (brReadBits(src, st, 1) != 0) {
    // Inverse Move-To-Front transform
    let mtf: usize = tmpScratch;
    for (let k: i32 = 0; k < 256; k++) store<u8>(mtf + (k as usize), k as u8);
    for (let k: i32 = 0; k < mapSize; k++) {
      let idx: i32 = load<u8>(cmap + (k as usize)) as i32;
      let val: u8 = load<u8>(mtf + (idx as usize));
      store<u8>(cmap + (k as usize), val);
      for (let j: i32 = idx; j > 0; j--) {
        store<u8>(mtf + (j as usize), load<u8>(mtf + ((j - 1) as usize)));
      }
      store<u8>(mtf, val);
    }
  }
}

function brInsertLen(src: usize, st: usize, code: i32): i32 {
  if (code < 6) return code;
  if (code < 8) return 6 + ((code - 6) << 1) + brReadBits(src, st, 1);
  if (code < 10) return 10 + ((code - 8) << 2) + brReadBits(src, st, 2);
  if (code < 12) return 18 + ((code - 10) << 3) + brReadBits(src, st, 3);
  if (code < 14) return 34 + ((code - 12) << 4) + brReadBits(src, st, 4);
  if (code < 16) return 66 + ((code - 14) << 5) + brReadBits(src, st, 5);
  if (code == 16) return 130 + brReadBits(src, st, 6);
  if (code == 17) return 194 + brReadBits(src, st, 7);
  if (code == 18) return 322 + brReadBits(src, st, 8);
  if (code == 19) return 578 + brReadBits(src, st, 9);
  if (code == 20) return 1090 + brReadBits(src, st, 10);
  if (code == 21) return 2114 + brReadBits(src, st, 12);
  if (code == 22) return 6210 + brReadBits(src, st, 14);
  return 22594 + brReadBits(src, st, 24);
}

function brCopyLen(src: usize, st: usize, code: i32): i32 {
  if (code < 8) return code + 2;
  if (code < 10) return 10 + ((code - 8) << 1) + brReadBits(src, st, 1);
  if (code < 12) return 14 + ((code - 10) << 2) + brReadBits(src, st, 2);
  if (code < 14) return 22 + ((code - 12) << 3) + brReadBits(src, st, 3);
  if (code < 16) return 38 + ((code - 14) << 4) + brReadBits(src, st, 4);
  if (code < 18) return 70 + ((code - 16) << 5) + brReadBits(src, st, 5);
  if (code == 18) return 134 + brReadBits(src, st, 6);
  if (code == 19) return 198 + brReadBits(src, st, 7);
  if (code == 20) return 326 + brReadBits(src, st, 8);
  if (code == 21) return 582 + brReadBits(src, st, 9);
  if (code == 22) return 1094 + brReadBits(src, st, 10);
  return 2118 + brReadBits(src, st, 24);
}

function brSignedLut(b: i32): i32 {
  if (b == 0) return 0;
  if (b <= 15) return 1;
  if (b <= 47) return 2;
  if (b <= 127) return 3;
  if (b <= 207) return 4;
  if (b <= 239) return 5;
  if (b <= 254) return 6;
  return 7;
}

function brLiteralContext(p1: i32, p2: i32, mode: i32): i32 {
  if (mode == 0) return p1 & 0x3F; // LSB6
  if (mode == 1) return p1 >> 2;   // MSB6
  if (mode == 2) {
    // UTF8
    let lut0: i32 = 0;
    if (p1 >= 0xC0) lut0 = 2 if (p1 >= 0xE0) else 1;
    let lut1: i32 = 1 if (p2 >= 0x80) else 0;
    return (lut0 << 4) | (lut1 << 3) | ((p1 >> 3) & 7);
  }
  // Signed (RFC 7932 Section 7.1 kSignedLookup)
  return (brSignedLut(p1) << 3) | brSignedLut(p2);
}

function brDictBits(len: i32): i32 {
  if (len == 4 || len == 5) return 10;
  if (len >= 6 && len <= 9) return 11;
  if (len >= 10 && len <= 17) return 10;
  if (len >= 18 && len <= 21) return 9;
  if (len == 22 || len == 23) return 8;
  if (len == 24) return 7;
  return 0;
}

function brDictOffset(len: i32): i32 {
  if (len == 4) return 0;
  if (len == 5) return 4096;
  if (len == 6) return 9216;
  if (len == 7) return 21504;
  if (len == 8) return 35840;
  if (len == 9) return 52224;
  if (len == 10) return 70656;
  if (len == 11) return 80896;
  if (len == 12) return 92160;
  if (len == 13) return 104448;
  if (len == 14) return 117760;
  if (len == 15) return 132096;
  if (len == 16) return 147456;
  if (len == 17) return 163840;
  if (len == 18) return 181248;
  if (len == 19) return 190464;
  if (len == 20) return 200192;
  if (len == 21) return 210432;
  if (len == 22) return 221184;
  if (len == 23) return 226816;
  if (len == 24) return 232704;
  return -1;
}

// Emit a static dictionary word with basic RFC 7932 Appendix B transforms (0: id, 1..9: omitLast, 12..20: omitFirst, 44: upperFirst)
function brEmitDictWord(dictPtr: usize, copyLen: i32, wordId: i32, dst: usize, outPos: i32, metaEnd: i32): i32 {
  let nb: i32 = brDictBits(copyLen);
  let baseOff: i32 = brDictOffset(copyLen);
  if (nb <= 0 || baseOff < 0) return -1;
  let mask: i32 = (1 << nb) - 1;
  let idx: i32 = wordId & mask;
  let xform: i32 = wordId >> nb;
  let wOff: i32 = (baseOff >> 1) + idx * copyLen;
  if (wOff + copyLen > 122784) return -1;
  let omitFirst: i32 = 0;
  let omitLast: i32 = 0;
  if (xform >= 1 && xform <= 9) omitLast = xform;
  else if (xform >= 12 && xform <= 20) omitFirst = xform - 11;
  let upperFirst: bool = (xform == 44 || xform == 9);
  let pos: i32 = outPos;
  for (let i: i32 = omitFirst; i < copyLen - omitLast && pos < metaEnd; i++) {
    let ch: i32 = load<u8>(dictPtr + ((wOff + i) as usize)) as i32;
    if (upperFirst && i == omitFirst && ch >= 97 && ch <= 122) ch -= 32;
    store<u8>(dst + (pos as usize), ch as u8);
    pos += 1;
  }
  return pos;
}

export function decompressBrotli(
  src: usize,
  srcLen: i32,
  dst: usize,
  dstCap: i32,
  scratch: usize
): i32 {
  return decompressBrotliWithDict(src, srcLen, dst, dstCap, scratch, 0);
}

// Decompress RFC 7932 Brotli stream with optional 122,784-byte static dictionary `dictPtr`.
// `scratch` requires >= 131072 (128 KB) bytes for Huffman trees, context maps, and work buffers.
// Returns decompressed length >= 0, or < 0 on error.
export function decompressBrotliWithDict(
  src: usize,
  srcLen: i32,
  dst: usize,
  dstCap: i32,
  scratch: usize,
  dictPtr: usize
): i32 {
  if (src == 0 || dst == 0 || scratch == 0 || srcLen <= 0) return -1;
  let st: usize = scratch;
  brInitReader(st, srcLen);
  let wbits: i32 = brReadWBits(src, st);
  let maxBackwardDist: i32 = (1 << wbits) - 16;

  // Layout in scratch:
  //   0..63: reader state + distRing[4] at 16..31
  //   64..127: ctxModes[64]
  //   128..4223: btype/blen tables (6 * 512 bytes = 3072 -> let's use 3072 each, 6*3072 = 18432)
  //   Let's give generous non-overlapping regions inside 128KB:
  //   64..319: ctxModes (256 bytes)
  //   512..2559: cmapL (2048 bytes, up to 32 trees * 64)
  //   2560..3071: cmapD (512 bytes, up to 128 trees * 4)
  //   4096..22527: 6 block-switch Huffman tables (L/I/D type + L/I/D len, each 3072)
  //   24576..49151: htreeI (up to 8 * 3072 = 24576 -> max 8 I-trees)
  //   49152..73727: htreeD (up to 8 * 3072 = 24576 -> max 8 D-trees)
  //   73728..122879: htreeL (up to 16 * 3072 = 49152 -> max 16 L-trees)
  //   122880..131071: tmpScratch (8192 bytes)
  let distRing: usize = scratch + 16;
  store<i32>(distRing, 4);
  store<i32>(distRing + 4, 11);
  store<i32>(distRing + 8, 15);
  store<i32>(distRing + 12, 16);

  let ctxModes: usize = scratch + 64;
  let cmapL: usize = scratch + 512;
  let cmapD: usize = scratch + 2560;
  let btypeTblL: usize = scratch + 4096;
  let blenTblL:  usize = scratch + 7168;
  let btypeTblI: usize = scratch + 10240;
  let blenTblI:  usize = scratch + 13312;
  let btypeTblD: usize = scratch + 16384;
  let blenTblD:  usize = scratch + 19456;
  let htreeI: usize = scratch + 24576;
  let htreeD: usize = scratch + 49152;
  let htreeL: usize = scratch + 73728;
  let tmpScratch: usize = scratch + 122880;

  let outPos: i32 = 0;
  let isLast: i32 = 0;
  while (isLast == 0) {
    isLast = brReadBits(src, st, 1);
    if (isLast != 0 && brReadBits(src, st, 1) != 0) {
      break; // ISLASTEMPTY
    }
    let mnibbles: i32 = brReadBits(src, st, 2);
    if (mnibbles == 3) {
      // Metadata block
      brReadBits(src, st, 1); // reserved
      let mskipbytes: i32 = brReadBits(src, st, 2);
      let mskipLen: i32 = 0;
      if (mskipbytes > 0) mskipLen = brReadBits(src, st, mskipbytes * 8) + 1;
      brAlignByte(st);
      let curPos: i32 = load<i32>(st);
      store<i32>(st, curPos + mskipLen);
      continue;
    }
    let mlen: i32 = brReadBits(src, st, (mnibbles + 4) * 4) + 1;
    let isUncomp: i32 = 0;
    if (isLast == 0) isUncomp = brReadBits(src, st, 1);
    if (isUncomp != 0) {
      brAlignByte(st);
      let curPos: i32 = load<i32>(st);
      let srcLen2: i32 = load<i32>(st + 12);
      if (outPos + mlen > dstCap || curPos + mlen > srcLen2) return -2;
      for (let i: i32 = 0; i < mlen; i++) {
        store<u8>(dst + ((outPos + i) as usize), load<u8>(src + ((curPos + i) as usize)));
      }
      outPos = outPos + mlen;
      store<i32>(st, curPos + mlen);
      continue;
    }

    // Compressed meta-block
    let nbltypesL: i32 = brReadVarLen256(src, st);
    let blenL: i32 = 1 << 28;
    if (nbltypesL >= 2) {
      brReadPrefixCode(src, st, nbltypesL + 2, btypeTblL, tmpScratch);
      brReadPrefixCode(src, st, 26, blenTblL, tmpScratch);
      blenL = brReadBlockLen(src, st, blenTblL);
    }
    let nbltypesI: i32 = brReadVarLen256(src, st);
    let blenI: i32 = 1 << 28;
    if (nbltypesI >= 2) {
      brReadPrefixCode(src, st, nbltypesI + 2, btypeTblI, tmpScratch);
      brReadPrefixCode(src, st, 26, blenTblI, tmpScratch);
      blenI = brReadBlockLen(src, st, blenTblI);
    }
    let nbltypesD: i32 = brReadVarLen256(src, st);
    let blenD: i32 = 1 << 28;
    if (nbltypesD >= 2) {
      brReadPrefixCode(src, st, nbltypesD + 2, btypeTblD, tmpScratch);
      brReadPrefixCode(src, st, 26, blenTblD, tmpScratch);
      blenD = brReadBlockLen(src, st, blenTblD);
    }

    let npostfix: i32 = brReadBits(src, st, 2);
    let ndirect: i32 = brReadBits(src, st, 4) << npostfix;
    for (let i: i32 = 0; i < nbltypesL; i++) {
      store<u8>(ctxModes + (i as usize), brReadBits(src, st, 2) as u8);
    }
    let ntreesL: i32 = brReadVarLen256(src, st);
    brReadContextMap(src, st, cmapL, nbltypesL * 64, ntreesL, tmpScratch);
    let ntreesD: i32 = brReadVarLen256(src, st);
    brReadContextMap(src, st, cmapD, nbltypesD * 4, ntreesD, tmpScratch);

    if (ntreesL > 16 || nbltypesI > 8 || ntreesD > 8) return -3;
    for (let i: i32 = 0; i < ntreesL; i++) {
      brReadPrefixCode(src, st, 256, htreeL + ((i * 3072) as usize), tmpScratch);
    }
    for (let i: i32 = 0; i < nbltypesI; i++) {
      brReadPrefixCode(src, st, 704, htreeI + ((i * 3072) as usize), tmpScratch);
    }
    let distAlpha: i32 = 16 + ndirect + (48 << npostfix);
    for (let i: i32 = 0; i < ntreesD; i++) {
      brReadPrefixCode(src, st, distAlpha, htreeD + ((i * 3072) as usize), tmpScratch);
    }

    let btypeL: i32 = 0; let prevBtypeL: i32 = 1;
    let btypeI: i32 = 0; let prevBtypeI: i32 = 1;
    let btypeD: i32 = 0; let prevBtypeD: i32 = 1;
    let metaEnd: i32 = outPos + mlen;
    if (metaEnd > dstCap) return -4;

    while (outPos < metaEnd) {
      if (blenI == 0) {
        let btSym: i32 = brDecodeFast(src, st, btypeTblI);
        let nb: i32 = prevBtypeI if (btSym == 0) else (((btypeI + 1) % nbltypesI) if (btSym == 1) else (btSym - 2));
        prevBtypeI = btypeI;
        btypeI = nb;
        blenI = brReadBlockLen(src, st, blenTblI);
      }
      blenI = blenI - 1;
      let icSym: i32 = brDecodeFast(src, st, htreeI + ((btypeI * 3072) as usize));
      let blk: i32 = icSym >> 6;
      let insBase: i32 = 0;
      let copyBase: i32 = 0;
      let useLastDist: i32 = 0;
      if (blk == 0) { insBase = 0; copyBase = 0; useLastDist = 1; }
      else if (blk == 1) { insBase = 0; copyBase = 8; useLastDist = 1; }
      else if (blk == 2) { insBase = 0; copyBase = 0; }
      else if (blk == 3) { insBase = 0; copyBase = 8; }
      else if (blk == 4) { insBase = 8; copyBase = 0; }
      else if (blk == 5) { insBase = 8; copyBase = 8; }
      else if (blk == 6) { insBase = 0; copyBase = 16; }
      else if (blk == 7) { insBase = 16; copyBase = 0; }
      else if (blk == 8) { insBase = 8; copyBase = 16; }
      else if (blk == 9) { insBase = 16; copyBase = 8; }
      else { insBase = 16; copyBase = 16; }

      let insLen: i32 = brInsertLen(src, st, insBase + ((icSym >> 3) & 7));
      let copyLen: i32 = brCopyLen(src, st, copyBase + (icSym & 7));

      for (let k: i32 = 0; k < insLen && outPos < metaEnd; k++) {
        if (blenL == 0) {
          let btSym: i32 = brDecodeFast(src, st, btypeTblL);
          let nb: i32 = prevBtypeL if (btSym == 0) else (((btypeL + 1) % nbltypesL) if (btSym == 1) else (btSym - 2));
          prevBtypeL = btypeL;
          btypeL = nb;
          blenL = brReadBlockLen(src, st, blenTblL);
        }
        blenL = blenL - 1;
        let p1: i32 = (load<u8>(dst + ((outPos - 1) as usize)) as i32) if (outPos >= 1) else 0;
        let p2: i32 = (load<u8>(dst + ((outPos - 2) as usize)) as i32) if (outPos >= 2) else 0;
        let mode: i32 = load<u8>(ctxModes + (btypeL as usize)) as i32;
        let ctx: i32 = brLiteralContext(p1, p2, mode);
        let treeIdx: i32 = load<u8>(cmapL + ((btypeL * 64 + ctx) as usize)) as i32;
        let lit: i32 = brDecodeFast(src, st, htreeL + ((treeIdx * 3072) as usize));
        store<u8>(dst + (outPos as usize), lit as u8);
        outPos = outPos + 1;
      }
      if (outPos >= metaEnd) break;

      let dist: i32 = 0;
      if (useLastDist != 0) {
        dist = load<i32>(distRing);
      } else {
        if (blenD == 0) {
          let btSym: i32 = brDecodeFast(src, st, btypeTblD);
          let nb: i32 = prevBtypeD if (btSym == 0) else (((btypeD + 1) % nbltypesD) if (btSym == 1) else (btSym - 2));
          prevBtypeD = btypeD;
          btypeD = nb;
          blenD = brReadBlockLen(src, st, blenTblD);
        }
        blenD = blenD - 1;
        let dCtx: i32 = copyLen - 2;
        if (dCtx > 3) dCtx = 3;
        let dTreeIdx: i32 = load<u8>(cmapD + ((btypeD * 4 + dCtx) as usize)) as i32;
        let dCode: i32 = brDecodeFast(src, st, htreeD + ((dTreeIdx * 3072) as usize));
        if (dCode < 16) {
          // Ring buffer short codes 0..15 (RFC 7932 Section 4)
          if (dCode == 0) dist = load<i32>(distRing);
          else if (dCode == 1) dist = load<i32>(distRing + 4);
          else if (dCode == 2) dist = load<i32>(distRing + 8);
          else if (dCode == 3) dist = load<i32>(distRing + 12);
          else if (dCode < 10) dist = load<i32>(distRing) + (-1 if (dCode == 4) else (1 if (dCode == 5) else (-2 if (dCode == 6) else (2 if (dCode == 7) else (-3 if (dCode == 8) else 3)))));
          else dist = load<i32>(distRing + 4) + (-1 if (dCode == 10) else (1 if (dCode == 11) else (-2 if (dCode == 12) else (2 if (dCode == 13) else (-3 if (dCode == 14) else 3)))));
        } else if (dCode < 16 + ndirect) {
          dist = dCode - 15;
        } else {
          let adj: i32 = dCode - 16 - ndirect;
          let nbits: i32 = 1 + (adj >> (npostfix + 1));
          let hcode: i32 = adj >> npostfix;
          let lcode: i32 = adj & ((1 << npostfix) - 1);
          let offset: i32 = ((2 + (hcode & 1)) << nbits) - 4;
          let extra: i32 = brReadBits(src, st, nbits);
          dist = ((offset + extra) << npostfix) + lcode + ndirect + 1;
        }
        let maxDistNow: i32 = outPos if outPos < maxBackwardDist else maxBackwardDist;
        if (dCode != 0 && dist > 0 && dist <= maxDistNow) {
          store<i32>(distRing + 12, load<i32>(distRing + 8));
          store<i32>(distRing + 8, load<i32>(distRing + 4));
          store<i32>(distRing + 4, load<i32>(distRing));
          store<i32>(distRing, dist);
        }
      }

      let maxDistNow: i32 = outPos if outPos < maxBackwardDist else maxBackwardDist;
      if (dist > maxDistNow) {
        if (dictPtr != 0) {
          let nextOut: i32 = brEmitDictWord(dictPtr, copyLen, dist - maxDistNow - 1, dst, outPos, metaEnd);
          if (nextOut < 0) return -5;
          outPos = nextOut;
          continue;
        }
        return -5;
      }
      if (dist <= 0) return -5;
      for (let k: i32 = 0; k < copyLen && outPos < metaEnd; k++) {
        store<u8>(dst + (outPos as usize), load<u8>(dst + ((outPos - dist) as usize)));
        outPos = outPos + 1;
      }
    }
  }
  return outPos;
}
