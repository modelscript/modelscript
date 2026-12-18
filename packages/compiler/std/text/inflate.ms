// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation RFC 1951 DEFLATE / zlib decompressor for compressed WOFF1 fonts.
// Uses a 4 KiB caller-provided scratch buffer; works on bare-metal x86-64 and WASM.

// Bitstream state stored at scratch4k + 0..16:
//   +0: src (i64), +8: srcLen (i32), +12: bytePos (i32), +16: bitBuf (i32), +20: bitCnt (i32)

function bsEnsure(st: usize, nBits: i32): void {
  let cnt: i32 = load<i32>(st + 20);
  if (cnt >= nBits) return;
  let src: usize = load<i64>(st + 0) as usize;
  let len: i32 = load<i32>(st + 8);
  let pos: i32 = load<i32>(st + 12);
  let buf: i32 = load<i32>(st + 16);
  while (cnt < nBits && pos < len) {
    buf = buf | ((load<u8>(src + (pos as usize)) as i32) << cnt);
    pos += 1;
    cnt += 8;
  }
  store<i32>(st + 12, pos);
  store<i32>(st + 16, buf);
  store<i32>(st + 20, cnt);
}

function bsRead(st: usize, nBits: i32): i32 {
  if (nBits == 0) return 0;
  bsEnsure(st, nBits);
  let buf: i32 = load<i32>(st + 16);
  let cnt: i32 = load<i32>(st + 20);
  let mask: i32 = (1 << nBits) - 1;
  let val: i32 = buf & mask;
  store<i32>(st + 16, (buf >> nBits) & ((1 << (cnt - nBits)) - 1));
  store<i32>(st + 20, cnt - nBits);
  return val;
}

function bsAlign(st: usize): void {
  let cnt: i32 = load<i32>(st + 20);
  let drop: i32 = cnt & 7;
  if (drop > 0) bsRead(st, drop);
}

// Canonical Huffman table layout (1024 bytes):
//   +0..63   : counts[16] (i32)
//   +64..127 : offs[16] (i32)
//   +128..   : syms[288] (i16 -> stored as i32 for speed: +128..+1280 => 1408 bytes)
function huffBuild(tbl: usize, lengths: usize, numSyms: i32): void {
  for (let i: i32 = 0; i < 16; i++) store<i32>(tbl + ((i * 4) as usize), 0);
  for (let i: i32 = 0; i < numSyms; i++) {
    let l: i32 = load<i32>(lengths + ((i * 4) as usize));
    if (l > 0 && l < 16) {
      let cPtr: usize = tbl + ((l * 4) as usize);
      store<i32>(cPtr, load<i32>(cPtr) + 1);
    }
  }
  let sum: i32 = 0;
  for (let b: i32 = 0; b < 16; b++) {
    store<i32>(tbl + ((64 + b * 4) as usize), sum);
    sum += load<i32>(tbl + ((b * 4) as usize));
  }
  for (let i: i32 = 0; i < numSyms; i++) {
    let l: i32 = load<i32>(lengths + ((i * 4) as usize));
    if (l > 0 && l < 16) {
      let oPtr: usize = tbl + ((64 + l * 4) as usize);
      let idx: i32 = load<i32>(oPtr);
      store<i32>(oPtr, idx + 1);
      store<i32>(tbl + ((128 + idx * 4) as usize), i);
    }
  }
}

function huffDecode(st: usize, tbl: usize): i32 {
  let code: i32 = 0;
  let first: i32 = 0;
  let index: i32 = 0;
  for (let len: i32 = 1; len <= 15; len++) {
    code = code | bsRead(st, 1);
    let count: i32 = load<i32>(tbl + ((len * 4) as usize));
    if (code - count < first) {
      return load<i32>(tbl + ((128 + (index + (code - first)) * 4) as usize));
    }
    index += count;
    first += count;
    first = first << 1;
    code = code << 1;
  }
  return -1;
}

function lenBase(sym: i32): i32 {
  if (sym <= 264) return 3 + (sym - 257);
  if (sym <= 268) return 11 + (sym - 265) * 2;
  if (sym <= 272) return 19 + (sym - 269) * 4;
  if (sym <= 276) return 35 + (sym - 273) * 8;
  if (sym <= 280) return 67 + (sym - 277) * 16;
  if (sym <= 284) return 131 + (sym - 281) * 32;
  return 258;
}

function lenExtra(sym: i32): i32 {
  if (sym <= 264 || sym == 285) return 0;
  return (sym - 261) / 4;
}

function distBase(sym: i32): i32 {
  if (sym <= 3) return sym + 1;
  let e: i32 = (sym - 2) >> 1;
  return 1 + ((2 + (sym & 1)) << e);
}

function distExtra(sym: i32): i32 {
  if (sym <= 3) return 0;
  return (sym - 2) >> 1;
}

function clOrder(idx: i32): i32 {
  if (idx == 0) return 16; if (idx == 1) return 17; if (idx == 2) return 18;
  if (idx == 3) return 0;  if (idx == 4) return 8;  if (idx == 5) return 7;
  if (idx == 6) return 9;  if (idx == 7) return 6;  if (idx == 8) return 10;
  if (idx == 9) return 5;  if (idx == 10) return 11; if (idx == 11) return 4;
  if (idx == 12) return 12; if (idx == 13) return 3; if (idx == 14) return 13;
  if (idx == 15) return 2; if (idx == 16) return 14; if (idx == 17) return 1;
  return 15;
}

export function inflateDeflate(src: usize, srcLen: i32, outBuf: usize, maxOut: i32, scratch4k: usize): i32 {
  if (src == 0 || srcLen <= 0 || outBuf == 0 || maxOut <= 0 || scratch4k == 0) return -1;
  let st: usize = scratch4k;               // 32 bytes
  let lens: usize = scratch4k + 64;        // 320 * 4 = 1280 bytes
  let litTbl: usize = scratch4k + 1344;    // 1408 bytes
  let distTbl: usize = scratch4k + 2752;   // 1408 bytes (total = 4160 bytes, fits in 4KiB..5KiB)

  store<i64>(st + 0, src as i64);
  store<i32>(st + 8, srcLen);
  store<i32>(st + 12, 0);
  store<i32>(st + 16, 0);
  store<i32>(st + 20, 0);

  let outPos: i32 = 0;
  let bfinal: i32 = 0;
  while (bfinal == 0) {
    bfinal = bsRead(st, 1);
    let btype: i32 = bsRead(st, 2);
    if (btype == 0) {
      bsAlign(st);
      let sLen: i32 = bsRead(st, 16);
      let nLen: i32 = bsRead(st, 16);
      if ((sLen ^ 0xFFFF) != nLen) return -2;
      let pos: i32 = load<i32>(st + 12);
      if (pos + sLen > srcLen || outPos + sLen > maxOut) return -3;
      for (let i: i32 = 0; i < sLen; i++) {
        store<u8>(outBuf + ((outPos + i) as usize), load<u8>(src + ((pos + i) as usize)));
      }
      store<i32>(st + 12, pos + sLen);
      outPos += sLen;
      continue;
    }
    if (btype == 3) return -4;

    if (btype == 1) {
      for (let i: i32 = 0; i <= 143; i++) store<i32>(lens + ((i * 4) as usize), 8);
      for (let i: i32 = 144; i <= 255; i++) store<i32>(lens + ((i * 4) as usize), 9);
      for (let i: i32 = 256; i <= 279; i++) store<i32>(lens + ((i * 4) as usize), 7);
      for (let i: i32 = 280; i <= 287; i++) store<i32>(lens + ((i * 4) as usize), 8);
      huffBuild(litTbl, lens, 288);
      for (let i: i32 = 0; i < 32; i++) store<i32>(lens + ((i * 4) as usize), 5);
      huffBuild(distTbl, lens, 32);
    } else {
      let hlit: i32 = bsRead(st, 5) + 257;
      let hdist: i32 = bsRead(st, 5) + 1;
      let hclen: i32 = bsRead(st, 4) + 4;
      for (let i: i32 = 0; i < 19; i++) store<i32>(lens + ((i * 4) as usize), 0);
      for (let i: i32 = 0; i < hclen; i++) {
        store<i32>(lens + ((clOrder(i) * 4) as usize), bsRead(st, 3));
      }
      huffBuild(distTbl, lens, 19);
      let totalCodes: i32 = hlit + hdist;
      let ci: i32 = 0;
      while (ci < totalCodes) {
        let sym: i32 = huffDecode(st, distTbl);
        if (sym < 0) return -5;
        if (sym < 16) {
          store<i32>(lens + ((ci * 4) as usize), sym);
          ci += 1;
        } else {
          let rep: i32 = 0;
          let val: i32 = 0;
          if (sym == 16) { val = load<i32>(lens + (((ci - 1) * 4) as usize)) if ci > 0 else 0; rep = 3 + bsRead(st, 2); }
          else if (sym == 17) { val = 0; rep = 3 + bsRead(st, 3); }
          else { val = 0; rep = 11 + bsRead(st, 7); }
          for (let r: i32 = 0; r < rep && ci < totalCodes; r++) {
            store<i32>(lens + ((ci * 4) as usize), val);
            ci += 1;
          }
        }
      }
      huffBuild(litTbl, lens, hlit);
      huffBuild(distTbl, lens + ((hlit * 4) as usize), hdist);
    }

    while (true) {
      let sym: i32 = huffDecode(st, litTbl);
      if (sym < 0) return -6;
      if (sym < 256) {
        if (outPos >= maxOut) return -7;
        store<u8>(outBuf + (outPos as usize), sym as u8);
        outPos += 1;
      } else if (sym == 256) {
        break;
      } else {
        let length: i32 = lenBase(sym) + bsRead(st, lenExtra(sym));
        let dSym: i32 = huffDecode(st, distTbl);
        if (dSym < 0) return -8;
        let dist: i32 = distBase(dSym) + bsRead(st, distExtra(dSym));
        if (dist <= 0 || dist > outPos || outPos + length > maxOut) return -9;
        for (let i: i32 = 0; i < length; i++) {
          let b: u8 = load<u8>(outBuf + ((outPos - dist) as usize));
          store<u8>(outBuf + (outPos as usize), b);
          outPos += 1;
        }
      }
    }
  }
  return outPos;
}

export function inflateZlib(src: usize, srcLen: i32, outBuf: usize, maxOut: i32, scratch8k: usize): i32 {
  if (src == 0 || srcLen < 6) return -1;
  let flg: i32 = load<u8>(src + 1) as i32;
  let off: i32 = 2;
  if ((flg & 0x20) != 0) off += 4; // FDICT
  if (off >= srcLen) return -1;
  return inflateDeflate(src + (off as usize), srcLen - off, outBuf, maxOut, scratch8k);
}
