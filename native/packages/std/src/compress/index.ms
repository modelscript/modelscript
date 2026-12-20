// SPDX-License-Identifier: AGPL-3.0-or-later
// Compression and checksum primitives (`@modelscript/std/compress`):
//   - CRC-32 (IEEE 802.3 polynomial 0xEDB88320)
//   - Adler-32 (RFC 1950)
//   - Raw DEFLATE encoder (RFC 1951 LZ77 + fixed Huffman, stored fallback)
//   - Raw INFLATE decoder (RFC 1951 stored, fixed Huffman, and dynamic Huffman)
//   - gzip compress / decompress (RFC 1952 with FEXTRA/FNAME/FCOMMENT/FHCRC support)
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

const CRC32_POLY: u32 = 0xEDB88320 as u32;
const ADLER_MOD: u32 = 65521 as u32;
const WINDOW_SIZE: isize = 32768;
const WINDOW_MASK: isize = 32767;
const HASH_SIZE: isize = 4096;
const HASH_MASK: i32 = 4095;
const MIN_MATCH: isize = 3;
const MAX_MATCH: isize = 258;
const MAX_CHAIN: i32 = 32;
const MAX_STORED_BLOCK: isize = 65535;
const MAX_CODE_BITS: i32 = 15;
export const DEFAULT_MAX_INFLATE_BYTES: isize = 67108864;

let gCrc32Table: u32* = 0 as u32*;

function getCrc32Table(): u32* {
  if ((gCrc32Table as usize) != 0) return gCrc32Table;
  let table = alloc(1024) as u32*;
  for (let n: i32 = 0; n < 256; n += 1) {
    let c = n as u32;
    for (let k = 0; k < 8; k += 1) {
      if ((c & (1 as u32)) != (0 as u32)) {
        c = (c >> (1 as u32)) ^ CRC32_POLY;
      } else {
        c = c >> (1 as u32);
      }
    }
    table[n] = c;
  }
  gCrc32Table = table;
  return table;
}

function compressErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function readU16LE(data: u8*, pos: isize): u32 {
  return (data[pos] as u32) | ((data[pos + 1] as u32) << (8 as u32));
}

function readU32LE(data: u8*, pos: isize): u32 {
  return (data[pos] as u32) |
    ((data[pos + 1] as u32) << (8 as u32)) |
    ((data[pos + 2] as u32) << (16 as u32)) |
    ((data[pos + 3] as u32) << (24 as u32));
}

function writeU16LE(buf: ByteBuffer, v: u32): void {
  buf.writeByte((v & (255 as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (255 as u32)) as i32);
}

function writeU32LE(buf: ByteBuffer, v: u32): void {
  buf.writeByte((v & (255 as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (16 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (24 as u32)) & (255 as u32)) as i32);
}

function reverseBits(code: u32, len: i32): u32 {
  let r: u32 = 0 as u32;
  let c = code;
  for (let i = 0; i < len; i += 1) {
    r = (r << (1 as u32)) | (c & (1 as u32));
    c = c >> (1 as u32);
  }
  return r;
}

// IEEE 802.3 CRC-32 checksum.
export function crc32(data: u8*, len: isize): u32 {
  if ((data as usize) == 0 || len <= 0) return 0 as u32;
  let crc: u32 = 0xFFFFFFFF as u32;
  if (len < 32) {
    for (let i: isize = 0; i < len; i += 1) {
      crc = crc ^ (data[i] as u32);
      for (let b = 0; b < 8; b += 1) {
        if ((crc & (1 as u32)) != (0 as u32)) {
          crc = (crc >> (1 as u32)) ^ CRC32_POLY;
        } else {
          crc = crc >> (1 as u32);
        }
      }
    }
    return crc ^ (0xFFFFFFFF as u32);
  }

  let table = getCrc32Table();
  for (let i: isize = 0; i < len; i += 1) {
    let idx = ((crc ^ (data[i] as u32)) & (255 as u32)) as isize;
    crc = table[idx] ^ (crc >> (8 as u32));
  }
  return crc ^ (0xFFFFFFFF as u32);
}

export function crc32View(v: String): u32 {
  return crc32(v.data, v.len);
}

// RFC 1950 Adler-32 checksum.
export function adler32(data: u8*, len: isize): u32 {
  let a: u32 = 1 as u32;
  let b: u32 = 0 as u32;
  if ((data as usize) == 0 || len <= 0) return a;
  let pos: isize = 0;
  while (pos < len) {
    let chunkEnd = pos + 5552;
    if (chunkEnd > len) chunkEnd = len;
    while (pos < chunkEnd) {
      a = a + (data[pos] as u32);
      b = b + a;
      pos += 1;
    }
    a = a % ADLER_MOD;
    b = b % ADLER_MOD;
  }
  return (b << (16 as u32)) | a;
}

// RFC 1951 length & distance tables.
function lengthBase(idx: i32): i32 {
  switch (idx) {
    case 0: return 3;
    case 1: return 4;
    case 2: return 5;
    case 3: return 6;
    case 4: return 7;
    case 5: return 8;
    case 6: return 9;
    case 7: return 10;
    case 8: return 11;
    case 9: return 13;
    case 10: return 15;
    case 11: return 17;
    case 12: return 19;
    case 13: return 23;
    case 14: return 27;
    case 15: return 31;
    case 16: return 35;
    case 17: return 43;
    case 18: return 51;
    case 19: return 59;
    case 20: return 67;
    case 21: return 83;
    case 22: return 99;
    case 23: return 115;
    case 24: return 131;
    case 25: return 163;
    case 26: return 195;
    case 27: return 227;
    case 28: return 258;
    default: return 0;
  }
}

function lengthExtra(idx: i32): i32 {
  if (idx < 8 || idx == 28) return 0;
  if (idx < 28) return (idx - 4) / 4;
  return 0;
}

function distBase(idx: i32): i32 {
  switch (idx) {
    case 0: return 1;
    case 1: return 2;
    case 2: return 3;
    case 3: return 4;
    case 4: return 5;
    case 5: return 7;
    case 6: return 9;
    case 7: return 13;
    case 8: return 17;
    case 9: return 25;
    case 10: return 33;
    case 11: return 49;
    case 12: return 65;
    case 13: return 97;
    case 14: return 129;
    case 15: return 193;
    case 16: return 257;
    case 17: return 385;
    case 18: return 513;
    case 19: return 769;
    case 20: return 1025;
    case 21: return 1537;
    case 22: return 2049;
    case 23: return 3073;
    case 24: return 4097;
    case 25: return 6145;
    case 26: return 8193;
    case 27: return 12289;
    case 28: return 16385;
    case 29: return 24577;
    default: return 0;
  }
}

function distExtra(idx: i32): i32 {
  if (idx < 4) return 0;
  if (idx < 30) return (idx - 2) / 2;
  return 0;
}

function codeLenOrder(idx: i32): i32 {
  switch (idx) {
    case 0: return 16;
    case 1: return 17;
    case 2: return 18;
    case 3: return 0;
    case 4: return 8;
    case 5: return 7;
    case 6: return 9;
    case 7: return 6;
    case 8: return 10;
    case 9: return 5;
    case 10: return 11;
    case 11: return 4;
    case 12: return 12;
    case 13: return 3;
    case 14: return 13;
    case 15: return 2;
    case 16: return 14;
    case 17: return 1;
    case 18: return 15;
    default: return 0;
  }
}

class BitWriter {
  buf: ByteBuffer;
  bitBuf: u32;
  bitCount: i32;

  constructor(initialCap: isize) {
    this.buf = new ByteBuffer(initialCap);
    this.bitBuf = 0 as u32;
    this.bitCount = 0;
  }

  writeBits(val: u32, count: i32): void {
    let mask = ((1 as u32) << (count as u32)) - (1 as u32);
    this.bitBuf = this.bitBuf | ((val & mask) << (this.bitCount as u32));
    this.bitCount += count;
    while (this.bitCount >= 8) {
      this.buf.writeByte((this.bitBuf & (255 as u32)) as i32);
      this.bitBuf = this.bitBuf >> (8 as u32);
      this.bitCount -= 8;
    }
  }

  writeCodeRev(code: u32, len: i32): void {
    this.writeBits(reverseBits(code, len), len);
  }

  flush(): void {
    if (this.bitCount > 0) {
      this.buf.writeByte((this.bitBuf & (255 as u32)) as i32);
      this.bitBuf = 0 as u32;
      this.bitCount = 0;
    }
  }
}

function writeFixedLitLen(bw: BitWriter, sym: i32): void {
  if (sym < 144) {
    bw.writeCodeRev((48 + sym) as u32, 8);
  } else if (sym < 256) {
    bw.writeCodeRev((400 + (sym - 144)) as u32, 9);
  } else if (sym < 280) {
    bw.writeCodeRev((sym - 256) as u32, 7);
  } else {
    bw.writeCodeRev((192 + (sym - 280)) as u32, 8);
  }
}

function emitMatch(bw: BitWriter, matchLen: i32, matchDist: i32): void {
  // Encode length symbol (257..285)
  if (matchLen == 258) {
    writeFixedLitLen(bw, 285);
  } else {
    let lIdx = 0;
    while (lIdx < 28) {
      let base = lengthBase(lIdx);
      let nextBase = lengthBase(lIdx + 1);
      if (matchLen >= base && matchLen < nextBase) break;
      lIdx += 1;
    }
    let lExtra = lengthExtra(lIdx);
    writeFixedLitLen(bw, 257 + lIdx);
    if (lExtra > 0) {
      bw.writeBits((matchLen - lengthBase(lIdx)) as u32, lExtra);
    }
  }

  // Encode distance symbol (0..29)
  let dIdx = 0;
  while (dIdx < 29) {
    let nextDist = distBase(dIdx + 1);
    if (matchDist < nextDist) break;
    dIdx += 1;
  }
  let dExtra = distExtra(dIdx);
  bw.writeCodeRev(dIdx as u32, 5);
  if (dExtra > 0) {
    bw.writeBits((matchDist - distBase(dIdx)) as u32, dExtra);
  }
}

function hash3(data: u8*, pos: isize): i32 {
  let b0 = data[pos] as i32;
  let b1 = data[pos + 1] as i32;
  let b2 = data[pos + 2] as i32;
  return ((b0 << 10) ^ (b1 << 5) ^ b2) & HASH_MASK;
}

function encodeStoredBlocks(data: u8*, len: isize): ByteBuffer {
  let numBlocks: isize = 1;
  if (len > 0) {
    numBlocks = (len + MAX_STORED_BLOCK - 1) / MAX_STORED_BLOCK;
  }
  let out = new ByteBuffer(len + numBlocks * 5);
  if (len <= 0) {
    out.writeByte(1); // BFINAL=1, BTYPE=00
    writeU16LE(out, 0 as u32);
    writeU16LE(out, 0xFFFF as u32);
    return out;
  }
  let pos: isize = 0;
  while (pos < len) {
    let chunk = len - pos;
    if (chunk > MAX_STORED_BLOCK) chunk = MAX_STORED_BLOCK;
    let isFinal = (pos + chunk) >= len;
    out.writeByte(1 if isFinal else 0);
    let clen = chunk as u32;
    writeU16LE(out, clen);
    writeU16LE(out, clen ^ (0xFFFF as u32));
    out.writeBytes((data as usize + pos as usize) as u8*, chunk);
    pos += chunk;
  }
  return out;
}

// Raw RFC 1951 DEFLATE encoder: LZ77 + fixed Huffman, falling back to stored block(s) if larger.
export function deflateRaw(data: u8*, len: isize): ByteBuffer {
  if ((data as usize) == 0 || len <= 0) {
    return encodeStoredBlocks(data, 0);
  }

  let estCap = len / 2 + 16;
  if (estCap < 32) estCap = 32;
  let bw = new BitWriter(estCap);
  // BFINAL=1, BTYPE=01 (fixed Huffman)
  bw.writeBits(1 as u32, 1);
  bw.writeBits(1 as u32, 2);

  let head = alloc(HASH_SIZE * 4) as i32*;
  for (let i: isize = 0; i < HASH_SIZE; i += 1) head[i] = -1;
  let prev = alloc(WINDOW_SIZE * 4) as i32*;
  for (let i: isize = 0; i < WINDOW_SIZE; i += 1) prev[i] = -1;

  let pos: isize = 0;
  while (pos < len) {
    let bestLen: isize = 0;
    let bestDist: isize = 0;

    if (pos + MIN_MATCH <= len) {
      let h = hash3(data, pos);
      let cand = head[h] as isize;
      prev[pos & WINDOW_MASK] = head[h];
      head[h] = pos as i32;

      let prevCand = pos;
      let chain = 0;
      let maxLen = len - pos;
      if (maxLen > MAX_MATCH) maxLen = MAX_MATCH;

      while (cand >= 0 && cand < prevCand && (pos - cand) <= WINDOW_SIZE && chain < MAX_CHAIN) {
        if (data[cand] == data[pos] && data[cand + bestLen] == data[pos + bestLen]) {
          let mlen: isize = 0;
          while (mlen < maxLen && data[cand + mlen] == data[pos + mlen]) {
            mlen += 1;
          }
          if (mlen >= MIN_MATCH && mlen > bestLen) {
            bestLen = mlen;
            bestDist = pos - cand;
            if (bestLen == maxLen) break;
          }
        }
        prevCand = cand;
        cand = prev[cand & WINDOW_MASK] as isize;
        chain += 1;
      }
    }

    if (bestLen >= MIN_MATCH) {
      emitMatch(bw, bestLen as i32, bestDist as i32);
      // Insert skipped positions into the hash chain.
      let k: isize = 1;
      while (k < bestLen) {
        let p = pos + k;
        if (p + MIN_MATCH <= len) {
          let hk = hash3(data, p);
          prev[p & WINDOW_MASK] = head[hk];
          head[hk] = p as i32;
        }
        k += 1;
      }
      pos += bestLen;
    } else {
      writeFixedLitLen(bw, data[pos] as i32);
      pos += 1;
    }
  }

  // End-of-block symbol (256)
  writeFixedLitLen(bw, 256);
  bw.flush();

  let numStoredBlocks = (len + MAX_STORED_BLOCK - 1) / MAX_STORED_BLOCK;
  let storedSize = len + numStoredBlocks * 5;
  if (bw.buf.len >= storedSize) {
    return encodeStoredBlocks(data, len);
  }
  return bw.buf;
}

class BitReader {
  data: u8*;
  len: isize;
  pos: isize;
  bitBuf: u32;
  bitCount: i32;

  constructor(data: u8*, len: isize) {
    this.data = data;
    this.len = len;
    this.pos = 0;
    this.bitBuf = 0 as u32;
    this.bitCount = 0;
  }

  private ensureBits(n: i32): void {
    while (this.bitCount < n && this.pos < this.len) {
      this.bitBuf = this.bitBuf | ((this.data[this.pos] as u32) << (this.bitCount as u32));
      this.pos += 1;
      this.bitCount += 8;
    }
  }

  readBits(n: i32): u32 throws Error {
    if (n == 0) return 0 as u32;
    this.ensureBits(n);
    if (this.bitCount < n) {
      throw compressErr(ErrorKind.UnexpectedEof, "deflate: unexpected end of bitstream" as u8*);
    }
    let mask = ((1 as u32) << (n as u32)) - (1 as u32);
    let val = this.bitBuf & mask;
    this.bitBuf = this.bitBuf >> (n as u32);
    this.bitCount -= n;
    return val;
  }

  alignToByte(): void {
    let wholeBytes = (this.bitCount / 8) as isize;
    this.pos -= wholeBytes;
    this.bitBuf = 0 as u32;
    this.bitCount = 0;
  }

  readAlignedBytes(out: ByteBuffer, count: isize): void throws Error {
    if (this.pos + count > this.len) {
      throw compressErr(ErrorKind.UnexpectedEof, "deflate: truncated stored block" as u8*);
    }
    out.writeBytes((this.data as usize + this.pos as usize) as u8*, count);
    this.pos += count;
  }

  readAlignedU16LE(): u32 throws Error {
    if (this.pos + 2 > this.len) {
      throw compressErr(ErrorKind.UnexpectedEof, "deflate: truncated stored block header" as u8*);
    }
    let v = readU16LE(this.data, this.pos);
    this.pos += 2;
    return v;
  }
}

class HuffmanTable {
  counts: i32*;
  symbols: i32*;

  constructor(maxSyms: i32) {
    this.counts = alloc((MAX_CODE_BITS + 1) * 4) as i32*;
    this.symbols = alloc((maxSyms as isize) * 4) as i32*;
  }

  build(lengths: i32*, numSyms: i32): void throws Error {
    let offsets = alloc((MAX_CODE_BITS + 1) * 4) as i32*;
    for (let i = 0; i <= MAX_CODE_BITS; i += 1) {
      this.counts[i] = 0;
      offsets[i] = 0;
    }
    for (let sym = 0; sym < numSyms; sym += 1) {
      let l = lengths[sym];
      if (l < 0 || l > MAX_CODE_BITS) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: invalid Huffman code length" as u8*);
      }
      this.counts[l] = this.counts[l] + 1;
    }

    let left = 1;
    for (let l = 1; l <= MAX_CODE_BITS; l += 1) {
      left = (left << 1) - this.counts[l];
      if (left < 0) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: oversubscribed Huffman tree" as u8*);
      }
    }

    for (let l = 1; l < MAX_CODE_BITS; l += 1) {
      offsets[l + 1] = offsets[l] + this.counts[l];
    }

    for (let sym = 0; sym < numSyms; sym += 1) {
      let l = lengths[sym];
      if (l != 0) {
        let idx = offsets[l];
        this.symbols[idx] = sym;
        offsets[l] = idx + 1;
      }
    }
  }

  decode(br: BitReader): i32 throws Error {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let l = 1; l <= MAX_CODE_BITS; l += 1) {
      let bit = br.readBits(1) as i32;
      code = code | bit;
      let count = this.counts[l];
      if (code - count < first) {
        return this.symbols[index + (code - first)];
      }
      index += count;
      first = (first + count) << 1;
      code = code << 1;
    }
    throw compressErr(ErrorKind.InvalidInput, "deflate: invalid Huffman code" as u8*);
  }
}

function decodeHuffmanBlock(br: BitReader, litTree: HuffmanTable, distTree: HuffmanTable, out: ByteBuffer, maxOutputBytes: isize): void throws Error {
  while (true) {
    let sym = litTree.decode(br);
    if (sym < 256) {
      if (out.len + 1 > maxOutputBytes) {
        throw compressErr(ErrorKind.OutOfBounds, "deflate: decompressed output exceeds limit" as u8*);
      }
      out.writeByte(sym);
    } else if (sym == 256) {
      break;
    } else if (sym <= 285) {
      let lIdx = sym - 257;
      let extraBits = lengthExtra(lIdx);
      let extra = br.readBits(extraBits) as i32;
      let matchLen = (lengthBase(lIdx) + extra) as isize;

      let distSym = distTree.decode(br);
      if (distSym < 0 || distSym >= 30) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: invalid distance symbol" as u8*);
      }
      let dExtraBits = distExtra(distSym);
      let dExtra = br.readBits(dExtraBits) as i32;
      let matchDist = (distBase(distSym) + dExtra) as isize;
      if (matchDist <= 0 || matchDist > out.len) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: distance exceeds output window" as u8*);
      }
      if (out.len + matchLen > maxOutputBytes) {
        throw compressErr(ErrorKind.OutOfBounds, "deflate: decompressed output exceeds limit" as u8*);
      }

      out.ensure(matchLen);
      for (let i: isize = 0; i < matchLen; i += 1) {
        let srcIdx = out.len - matchDist;
        let b = out.data[srcIdx];
        out.data[out.len] = b;
        out.len += 1;
      }
    } else {
      throw compressErr(ErrorKind.InvalidInput, "deflate: invalid literal/length symbol" as u8*);
    }
  }
}

// Full RFC 1951 INFLATE decoder (stored, fixed Huffman, and dynamic Huffman blocks) with output size cap.
export function inflateRawWithLimit(data: u8*, len: isize, maxOutputBytes: isize): ByteBuffer throws Error {
  if (len < 0) throw compressErr(ErrorKind.InvalidInput, "deflate: negative input length" as u8*);
  if (maxOutputBytes < 0) throw compressErr(ErrorKind.InvalidInput, "deflate: negative output limit" as u8*);
  if ((data as usize) == 0 || len == 0) {
    throw compressErr(ErrorKind.UnexpectedEof, "deflate: empty input stream" as u8*);
  }

  let br = new BitReader(data, len);
  let outCap = len * 2;
  if (outCap < 64) outCap = 64;
  if (outCap > maxOutputBytes && maxOutputBytes > 0) outCap = maxOutputBytes;
  let out = new ByteBuffer(outCap);

  let litLengths = alloc(320 * 4) as i32*;
  let distLengths = alloc(32 * 4) as i32*;
  let clLengths = alloc(19 * 4) as i32*;
  let allLengths = alloc(320 * 4) as i32*;
  let litTree = new HuffmanTable(288);
  let distTree = new HuffmanTable(32);
  let clTree = new HuffmanTable(19);

  let bfinal: u32 = 0 as u32;
  while (bfinal == (0 as u32)) {
    bfinal = br.readBits(1);
    let btype = br.readBits(2) as i32;

    if (btype == 0) {
      br.alignToByte();
      let bLen = br.readAlignedU16LE();
      let bNLen = br.readAlignedU16LE();
      if ((bLen ^ (0xFFFF as u32)) != bNLen) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: stored block length mismatch" as u8*);
      }
      if (out.len + (bLen as isize) > maxOutputBytes) {
        throw compressErr(ErrorKind.OutOfBounds, "deflate: decompressed output exceeds limit" as u8*);
      }
      br.readAlignedBytes(out, bLen as isize);
    } else if (btype == 1) {
      for (let i = 0; i <= 143; i += 1) litLengths[i] = 8;
      for (let i = 144; i <= 255; i += 1) litLengths[i] = 9;
      for (let i = 256; i <= 279; i += 1) litLengths[i] = 7;
      for (let i = 280; i <= 287; i += 1) litLengths[i] = 8;
      for (let i = 0; i < 32; i += 1) distLengths[i] = 5;
      litTree.build(litLengths, 288);
      distTree.build(distLengths, 32);
      decodeHuffmanBlock(br, litTree, distTree, out, maxOutputBytes);
    } else if (btype == 2) {
      let hlit = (br.readBits(5) as i32) + 257;
      let hdist = (br.readBits(5) as i32) + 1;
      let hclen = (br.readBits(4) as i32) + 4;
      if (hlit > 286 || hdist > 30) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: invalid dynamic Huffman header counts" as u8*);
      }

      for (let i = 0; i < 19; i += 1) clLengths[i] = 0;
      for (let i = 0; i < hclen; i += 1) {
        clLengths[codeLenOrder(i)] = br.readBits(3) as i32;
      }
      clTree.build(clLengths, 19);

      let total = hlit + hdist;
      let idx = 0;
      while (idx < total) {
        let sym = clTree.decode(br);
        if (sym < 16) {
          allLengths[idx] = sym;
          idx += 1;
        } else {
          let repeatVal = 0;
          let repeatCount = 0;
          if (sym == 16) {
            if (idx == 0) {
              throw compressErr(ErrorKind.InvalidInput, "deflate: repeat code with no previous length" as u8*);
            }
            repeatVal = allLengths[idx - 1];
            repeatCount = 3 + (br.readBits(2) as i32);
          } else if (sym == 17) {
            repeatVal = 0;
            repeatCount = 3 + (br.readBits(3) as i32);
          } else if (sym == 18) {
            repeatVal = 0;
            repeatCount = 11 + (br.readBits(7) as i32);
          } else {
            throw compressErr(ErrorKind.InvalidInput, "deflate: invalid code length symbol" as u8*);
          }
          if (idx + repeatCount > total) {
            throw compressErr(ErrorKind.InvalidInput, "deflate: dynamic code lengths overflow" as u8*);
          }
          for (let r = 0; r < repeatCount; r += 1) {
            allLengths[idx] = repeatVal;
            idx += 1;
          }
        }
      }

      for (let i = 0; i < hlit; i += 1) litLengths[i] = allLengths[i];
      if (litLengths[256] == 0) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: missing end-of-block code" as u8*);
      }
      for (let i = 0; i < hdist; i += 1) distLengths[i] = allLengths[hlit + i];
      litTree.build(litLengths, hlit);
      distTree.build(distLengths, hdist);
      decodeHuffmanBlock(br, litTree, distTree, out, maxOutputBytes);
    } else {
      throw compressErr(ErrorKind.InvalidInput, "deflate: invalid block type 3" as u8*);
    }
  }

  return out;
}

// Full RFC 1951 INFLATE decoder (stored, fixed Huffman, and dynamic Huffman blocks).
export function inflateRaw(data: u8*, len: isize): ByteBuffer throws Error {
  return inflateRawWithLimit(data, len, DEFAULT_MAX_INFLATE_BYTES);
}

// RFC 1952 gzip compression.
export function gzipCompress(data: u8*, len: isize): ByteBuffer {
  let actualLen: isize = len if len > 0 else 0;
  let deflated = deflateRaw(data, actualLen);
  let out = new ByteBuffer(10 + deflated.len + 8);
  // Header: ID1=0x1f, ID2=0x8b, CM=8, FLG=0, MTIME=0, XFL=0, OS=255
  out.writeByte(0x1F);
  out.writeByte(0x8B);
  out.writeByte(8);
  out.writeByte(0);
  writeU32LE(out, 0 as u32);
  out.writeByte(0);
  out.writeByte(0xFF);
  // Compressed payload
  out.writeBytes(deflated.data, deflated.len);
  // Trailer: CRC32 + ISIZE mod 2^32
  writeU32LE(out, crc32(data, actualLen));
  writeU32LE(out, actualLen as u32);
  return out;
}

// RFC 1952 gzip decompression with header flag handling, output limit, and CRC32/ISIZE validation.
export function gzipDecompressWithLimit(data: u8*, len: isize, maxOutputBytes: isize): ByteBuffer throws Error {
  if ((data as usize) == 0 || len < 18) {
    throw compressErr(ErrorKind.UnexpectedEof, "gzip: input too short" as u8*);
  }
  if (data[0] != 0x1Fu8 || data[1] != 0x8Bu8) {
    throw compressErr(ErrorKind.InvalidInput, "gzip: invalid magic header" as u8*);
  }
  if (data[2] != 8u8) {
    throw compressErr(ErrorKind.InvalidInput, "gzip: unsupported compression method" as u8*);
  }
  let flg = data[3] as i32;
  if ((flg & 0xE0) != 0) {
    throw compressErr(ErrorKind.InvalidInput, "gzip: reserved header flag bits set" as u8*);
  }

  let payloadEnd = len - 8;
  let pos: isize = 10;

  // FEXTRA (0x04)
  if ((flg & 0x04) != 0) {
    if (pos + 2 > payloadEnd) {
      throw compressErr(ErrorKind.UnexpectedEof, "gzip: truncated FEXTRA length" as u8*);
    }
    let xlen = readU16LE(data, pos) as isize;
    pos += 2;
    if (pos + xlen > payloadEnd) {
      throw compressErr(ErrorKind.UnexpectedEof, "gzip: truncated FEXTRA data" as u8*);
    }
    pos += xlen;
  }

  // FNAME (0x08)
  if ((flg & 0x08) != 0) {
    while (pos < payloadEnd && data[pos] != 0u8) pos += 1;
    if (pos >= payloadEnd) {
      throw compressErr(ErrorKind.UnexpectedEof, "gzip: unterminated FNAME string" as u8*);
    }
    pos += 1;
  }

  // FCOMMENT (0x10)
  if ((flg & 0x10) != 0) {
    while (pos < payloadEnd && data[pos] != 0u8) pos += 1;
    if (pos >= payloadEnd) {
      throw compressErr(ErrorKind.UnexpectedEof, "gzip: unterminated FCOMMENT string" as u8*);
    }
    pos += 1;
  }

  // FHCRC (0x02)
  if ((flg & 0x02) != 0) {
    if (pos + 2 > payloadEnd) {
      throw compressErr(ErrorKind.UnexpectedEof, "gzip: truncated FHCRC field" as u8*);
    }
    let expectedHcrc = readU16LE(data, pos);
    let actualHcrc = crc32(data, pos) & (0xFFFF as u32);
    if (actualHcrc != expectedHcrc) {
      throw compressErr(ErrorKind.InvalidInput, "gzip: header CRC16 mismatch" as u8*);
    }
    pos += 2;
  }

  if (pos >= payloadEnd) {
    throw compressErr(ErrorKind.UnexpectedEof, "gzip: missing deflate payload" as u8*);
  }

  let out = inflateRawWithLimit((data as usize + pos as usize) as u8*, payloadEnd - pos, maxOutputBytes);

  let expectedCrc = readU32LE(data, payloadEnd);
  let expectedSize = readU32LE(data, payloadEnd + 4);
  let actualCrc = crc32(out.data, out.len);
  let actualSize = out.len as u32;

  if (actualCrc != expectedCrc) {
    throw compressErr(ErrorKind.InvalidInput, "gzip: CRC32 mismatch" as u8*);
  }
  if (actualSize != expectedSize) {
    throw compressErr(ErrorKind.InvalidInput, "gzip: ISIZE mismatch" as u8*);
  }

  return out;
}

export function gzipDecompress(data: u8*, len: isize): ByteBuffer throws Error {
  return gzipDecompressWithLimit(data, len, DEFAULT_MAX_INFLATE_BYTES);
}
