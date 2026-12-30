// SPDX-License-Identifier: AGPL-3.0-or-later
// Raw RFC 1951 DEFLATE encoder and INFLATE decoder (`@modelscript/std/compress/deflate`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { InputStream } from "@modelscript/std/io/stream";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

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

function compressErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function byteAt(data: u8*, pos: isize): u8 {
  unsafe {
    return data[pos];
  }
}

function ptrAdd(data: u8*, off: isize): u8* {
  unsafe {
    return ((data as usize) + (off as usize)) as u8*;
  }
}

function allocI32(count: isize): i32* {
  unsafe {
    return alloc((count * 4) as usize) as i32*;
  }
}

function i32At(p: i32*, idx: isize): i32 {
  unsafe {
    return p[idx];
  }
}

function setI32At(p: i32*, idx: isize, val: i32): void {
  unsafe {
    p[idx] = val;
  }
}

function readU16LE(data: u8*, pos: isize): u32 {
  unsafe {
    return (data[pos] as u32) | ((data[pos + 1] as u32) << (8 as u32));
  }
}

function writeU16LE(buf: ByteBuffer, v: u32): void {
  buf.writeByte((v & (255 as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (255 as u32)) as i32);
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
  unsafe {
    let b0 = data[pos] as i32;
    let b1 = data[pos + 1] as i32;
    let b2 = data[pos + 2] as i32;
    return ((b0 << 10) ^ (b1 << 5) ^ b2) & HASH_MASK;
  }
}

function encodeStoredBlocks(data: u8*, len: isize, isFinal: bool): ByteBuffer {
  let numBlocks: isize = 1;
  if (len > 0) {
    numBlocks = (len + MAX_STORED_BLOCK - 1) / MAX_STORED_BLOCK;
  }
  let out = new ByteBuffer(len + numBlocks * 5);
  if (len <= 0) {
    out.writeByte(1 if isFinal else 0); // BFINAL, BTYPE=00
    writeU16LE(out, 0 as u32);
    writeU16LE(out, 0xFFFF as u32);
    return out;
  }
  let pos: isize = 0;
  while (pos < len) {
    let chunk = len - pos;
    if (chunk > MAX_STORED_BLOCK) chunk = MAX_STORED_BLOCK;
    let lastChunk = isFinal && (pos + chunk) >= len;
    out.writeByte(1 if lastChunk else 0);
    let clen = chunk as u32;
    writeU16LE(out, clen);
    writeU16LE(out, clen ^ (0xFFFF as u32));
    out.writeBytes(ptrAdd(data, pos), chunk);
    pos += chunk;
  }
  return out;
}

// Emits a single RFC 1951 DEFLATE block (LZ77 + fixed Huffman, falling back to stored block(s) if larger).
export function deflateBlock(data: u8*, len: isize, isFinal: bool): ByteBuffer {
  if ((data as usize) == 0 || len <= 0) {
    return encodeStoredBlocks(data, 0, isFinal);
  }

  let estCap = len / 2 + 16;
  if (estCap < 32) estCap = 32;
  let bw = new BitWriter(estCap);
  bw.writeBits((1 as u32) if isFinal else (0 as u32), 1);
  bw.writeBits(1 as u32, 2);

  let head = allocI32(HASH_SIZE);
  for (let i: isize = 0; i < HASH_SIZE; i += 1) setI32At(head, i, -1);
  let prev = allocI32(WINDOW_SIZE);
  for (let i: isize = 0; i < WINDOW_SIZE; i += 1) setI32At(prev, i, -1);

  let pos: isize = 0;
  while (pos < len) {
    let bestLen: isize = 0;
    let bestDist: isize = 0;

    if (pos + MIN_MATCH <= len) {
      let h = hash3(data, pos) as isize;
      let cand = i32At(head, h) as isize;
      setI32At(prev, pos & WINDOW_MASK, cand as i32);
      setI32At(head, h, pos as i32);

      let prevCand = pos;
      let chain = 0;
      let maxLen = len - pos;
      if (maxLen > MAX_MATCH) maxLen = MAX_MATCH;

      while (cand >= 0 && cand < prevCand && (pos - cand) <= WINDOW_SIZE && chain < MAX_CHAIN) {
        if (byteAt(data, cand) == byteAt(data, pos) && byteAt(data, cand + bestLen) == byteAt(data, pos + bestLen)) {
          let mlen: isize = 0;
          while (mlen < maxLen && byteAt(data, cand + mlen) == byteAt(data, pos + mlen)) {
            mlen += 1;
          }
          if (mlen >= MIN_MATCH && mlen > bestLen) {
            bestLen = mlen;
            bestDist = pos - cand;
            if (bestLen == maxLen) break;
          }
        }
        prevCand = cand;
        cand = i32At(prev, cand & WINDOW_MASK) as isize;
        chain += 1;
      }
    }

    if (bestLen >= MIN_MATCH) {
      emitMatch(bw, bestLen as i32, bestDist as i32);
      let k: isize = 1;
      while (k < bestLen) {
        let p = pos + k;
        if (p + MIN_MATCH <= len) {
          let hk = hash3(data, p) as isize;
          setI32At(prev, p & WINDOW_MASK, i32At(head, hk));
          setI32At(head, hk, p as i32);
        }
        k += 1;
      }
      pos += bestLen;
    } else {
      writeFixedLitLen(bw, byteAt(data, pos) as i32);
      pos += 1;
    }
  }

  writeFixedLitLen(bw, 256);
  if (!isFinal) {
    // Append RFC 1951 empty stored block (Z_SYNC_FLUSH) so subsequent blocks start byte-aligned.
    bw.writeBits(0 as u32, 1);
    bw.writeBits(0 as u32, 2);
    bw.flush();
    bw.buf.writeByte(0);
    bw.buf.writeByte(0);
    bw.buf.writeByte(0xFF);
    bw.buf.writeByte(0xFF);
  } else {
    bw.flush();
  }

  let numStoredBlocks = (len + MAX_STORED_BLOCK - 1) / MAX_STORED_BLOCK;
  let storedSize = len + numStoredBlocks * 5;
  if (bw.buf.len >= storedSize) {
    return encodeStoredBlocks(data, len, isFinal);
  }
  return bw.buf;
}

// Raw RFC 1951 DEFLATE encoder: LZ77 + fixed Huffman, falling back to stored block(s) if larger.
export function deflateRaw(data: u8*, len: isize): ByteBuffer {
  return deflateBlock(data, len, true);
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
      this.bitBuf = this.bitBuf | ((byteAt(this.data, this.pos) as u32) << (this.bitCount as u32));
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
    out.writeBytes(ptrAdd(this.data, this.pos), count);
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
    this.counts = allocI32(MAX_CODE_BITS + 1);
    this.symbols = allocI32(maxSyms as isize);
  }

  build(lengths: i32*, numSyms: i32): void throws Error {
    let offsets = allocI32(MAX_CODE_BITS + 1);
    for (let i = 0; i <= MAX_CODE_BITS; i += 1) {
      setI32At(this.counts, i, 0);
      setI32At(offsets, i, 0);
    }
    for (let sym = 0; sym < numSyms; sym += 1) {
      let l = i32At(lengths, sym);
      if (l < 0 || l > MAX_CODE_BITS) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: invalid Huffman code length" as u8*);
      }
      setI32At(this.counts, l, i32At(this.counts, l) + 1);
    }

    let left = 1;
    for (let l = 1; l <= MAX_CODE_BITS; l += 1) {
      left = (left << 1) - i32At(this.counts, l);
      if (left < 0) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: oversubscribed Huffman tree" as u8*);
      }
    }

    for (let l = 1; l < MAX_CODE_BITS; l += 1) {
      setI32At(offsets, l + 1, i32At(offsets, l) + i32At(this.counts, l));
    }

    for (let sym = 0; sym < numSyms; sym += 1) {
      let l = i32At(lengths, sym);
      if (l != 0) {
        let idx = i32At(offsets, l);
        setI32At(this.symbols, idx, sym);
        setI32At(offsets, l, idx + 1);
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
      let count = i32At(this.counts, l);
      if (code - count < first) {
        return i32At(this.symbols, index + (code - first));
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
      unsafe {
        for (let i: isize = 0; i < matchLen; i += 1) {
          let srcIdx = out.len - matchDist;
          let b = out.data[srcIdx];
          out.data[out.len] = b;
          out.len += 1;
        }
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

  let litLengths = allocI32(320);
  let distLengths = allocI32(32);
  let clLengths = allocI32(19);
  let allLengths = allocI32(320);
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
      for (let i = 0; i <= 143; i += 1) setI32At(litLengths, i, 8);
      for (let i = 144; i <= 255; i += 1) setI32At(litLengths, i, 9);
      for (let i = 256; i <= 279; i += 1) setI32At(litLengths, i, 7);
      for (let i = 280; i <= 287; i += 1) setI32At(litLengths, i, 8);
      for (let i = 0; i < 32; i += 1) setI32At(distLengths, i, 5);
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

      for (let i = 0; i < 19; i += 1) setI32At(clLengths, i, 0);
      for (let i = 0; i < hclen; i += 1) {
        setI32At(clLengths, codeLenOrder(i), br.readBits(3) as i32);
      }
      clTree.build(clLengths, 19);

      let total = hlit + hdist;
      let idx = 0;
      while (idx < total) {
        let sym = clTree.decode(br);
        if (sym < 16) {
          setI32At(allLengths, idx, sym);
          idx += 1;
        } else {
          let repeatVal = 0;
          let repeatCount = 0;
          if (sym == 16) {
            if (idx == 0) {
              throw compressErr(ErrorKind.InvalidInput, "deflate: repeat code with no previous length" as u8*);
            }
            repeatVal = i32At(allLengths, idx - 1);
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
            setI32At(allLengths, idx, repeatVal);
            idx += 1;
          }
        }
      }

      for (let i = 0; i < hlit; i += 1) setI32At(litLengths, i, i32At(allLengths, i));
      if (i32At(litLengths, 256) == 0) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: missing end-of-block code" as u8*);
      }
      for (let i = 0; i < hdist; i += 1) setI32At(distLengths, i, i32At(allLengths, hlit + i));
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

const STREAM_INFLATE_IN_BUF_SIZE: usize = 4096;
const STREAM_INFLATE_COMPACT_AT: isize = 65536;

// Pull-streaming RFC 1951 INFLATE decoder reading input lazily in 4 KiB chunks and decoding
// one DEFLATE block at a time while preserving a 32 KiB LZ77 sliding window.
export class StreamInflateState {
  private input: InputStream;
  private inBuf: u8*;
  private inPos: isize;
  private inLen: isize;
  private inEof: bool;
  private bitBuf: u32;
  private bitCount: i32;
  private window: ByteBuffer;
  private readPos: isize;
  private totalOut: isize;
  private maxOutputBytes: isize;
  private done: bool;
  private started: bool;
  private litLengths: i32*;
  private distLengths: i32*;
  private clLengths: i32*;
  private allLengths: i32*;
  private litTree: HuffmanTable;
  private distTree: HuffmanTable;
  private clTree: HuffmanTable;

  constructor(input: InputStream, maxOutputBytes: isize = DEFAULT_MAX_INFLATE_BYTES) {
    this.input = input;
    unsafe {
      this.inBuf = alloc(STREAM_INFLATE_IN_BUF_SIZE) as u8*;
    }
    this.inPos = 0;
    this.inLen = 0;
    this.inEof = false;
    this.bitBuf = 0 as u32;
    this.bitCount = 0;
    this.window = new ByteBuffer(4096);
    this.readPos = 0;
    this.totalOut = 0;
    this.maxOutputBytes = maxOutputBytes;
    this.done = false;
    this.started = false;
    this.litLengths = allocI32(320);
    this.distLengths = allocI32(32);
    this.clLengths = allocI32(19);
    this.allLengths = allocI32(320);
    this.litTree = new HuffmanTable(288);
    this.distTree = new HuffmanTable(32);
    this.clTree = new HuffmanTable(19);
  }

  isDone(): bool {
    return this.done;
  }

  private refill(): bool throws Error {
    if (this.inEof) return false;
    let n = this.input.read(this.inBuf, STREAM_INFLATE_IN_BUF_SIZE);
    if (n <= 0) {
      this.inPos = 0;
      this.inLen = 0;
      this.inEof = true;
      return false;
    }
    this.inPos = 0;
    this.inLen = n as isize;
    return true;
  }

  private pullByte(): i32 throws Error {
    if (this.inPos >= this.inLen) {
      if (!this.refill()) return -1;
    }
    let b = byteAt(this.inBuf, this.inPos) as i32;
    this.inPos += 1;
    return b;
  }

  private ensureBits(n: i32): void throws Error {
    while (this.bitCount < n) {
      let b = this.pullByte();
      if (b < 0) break;
      this.bitBuf = this.bitBuf | ((b as u32) << (this.bitCount as u32));
      this.bitCount += 8;
    }
  }

  private readBits(n: i32): u32 throws Error {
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

  private alignToByte(): void {
    let discard = this.bitCount & 7;
    if (discard > 0) {
      this.bitBuf = this.bitBuf >> (discard as u32);
      this.bitCount -= discard;
    }
  }

  private readAlignedByte(): i32 throws Error {
    if (this.bitCount >= 8) {
      let b = (this.bitBuf & (255 as u32)) as i32;
      this.bitBuf = this.bitBuf >> (8 as u32);
      this.bitCount -= 8;
      return b;
    }
    return this.pullByte();
  }

  private readAlignedU16LE(): u32 throws Error {
    let lo = this.readAlignedByte();
    if (lo < 0) {
      throw compressErr(ErrorKind.UnexpectedEof, "deflate: truncated stored block header" as u8*);
    }
    let hi = this.readAlignedByte();
    if (hi < 0) {
      throw compressErr(ErrorKind.UnexpectedEof, "deflate: truncated stored block header" as u8*);
    }
    return (lo as u32) | ((hi as u32) << (8 as u32));
  }

  private readAlignedBytesToWindow(count: isize): void throws Error {
    if (count <= 0) return;
    if (this.totalOut + count > this.maxOutputBytes) {
      throw compressErr(ErrorKind.OutOfBounds, "deflate: decompressed output exceeds limit" as u8*);
    }
    this.window.ensure(count);
    let rem = count;
    while (rem > 0 && this.bitCount >= 8) {
      let b = this.readAlignedByte();
      this.window.writeByte(b);
      this.totalOut += 1;
      rem -= 1;
    }
    while (rem > 0) {
      if (this.inPos >= this.inLen) {
        if (!this.refill()) {
          throw compressErr(ErrorKind.UnexpectedEof, "deflate: truncated stored block" as u8*);
        }
      }
      let avail = this.inLen - this.inPos;
      let take = rem;
      if (avail < take) take = avail;
      this.window.writeBytes(ptrAdd(this.inBuf, this.inPos), take);
      this.inPos += take;
      this.totalOut += take;
      rem -= take;
    }
  }

  private decodeSymbol(tree: HuffmanTable): i32 throws Error {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let l = 1; l <= MAX_CODE_BITS; l += 1) {
      let bit = this.readBits(1) as i32;
      code = code | bit;
      let count = i32At(tree.counts, l);
      if (code - count < first) {
        return i32At(tree.symbols, index + (code - first));
      }
      index += count;
      first = (first + count) << 1;
      code = code << 1;
    }
    throw compressErr(ErrorKind.InvalidInput, "deflate: invalid Huffman code" as u8*);
  }

  private decodeHuffmanBlockStream(): void throws Error {
    while (true) {
      let sym = this.decodeSymbol(this.litTree);
      if (sym < 256) {
        if (this.totalOut + 1 > this.maxOutputBytes) {
          throw compressErr(ErrorKind.OutOfBounds, "deflate: decompressed output exceeds limit" as u8*);
        }
        this.window.writeByte(sym);
        this.totalOut += 1;
      } else if (sym == 256) {
        break;
      } else if (sym <= 285) {
        let lIdx = sym - 257;
        let extraBits = lengthExtra(lIdx);
        let extra = this.readBits(extraBits) as i32;
        let matchLen = (lengthBase(lIdx) + extra) as isize;

        let distSym = this.decodeSymbol(this.distTree);
        if (distSym < 0 || distSym >= 30) {
          throw compressErr(ErrorKind.InvalidInput, "deflate: invalid distance symbol" as u8*);
        }
        let dExtraBits = distExtra(distSym);
        let dExtra = this.readBits(dExtraBits) as i32;
        let matchDist = (distBase(distSym) + dExtra) as isize;
        if (matchDist <= 0 || matchDist > this.window.len) {
          throw compressErr(ErrorKind.InvalidInput, "deflate: distance exceeds output window" as u8*);
        }
        if (this.totalOut + matchLen > this.maxOutputBytes) {
          throw compressErr(ErrorKind.OutOfBounds, "deflate: decompressed output exceeds limit" as u8*);
        }

        this.window.ensure(matchLen);
        unsafe {
          for (let i: isize = 0; i < matchLen; i += 1) {
            let srcIdx = this.window.len - matchDist;
            let b = this.window.data[srcIdx];
            this.window.data[this.window.len] = b;
            this.window.len += 1;
          }
        }
        this.totalOut += matchLen;
      } else {
        throw compressErr(ErrorKind.InvalidInput, "deflate: invalid literal/length symbol" as u8*);
      }
    }
  }

  private stepBlock(): bool throws Error {
    if (this.done) return false;
    if (!this.started) {
      if (this.maxOutputBytes < 0) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: negative output limit" as u8*);
      }
      this.started = true;
      this.ensureBits(1);
      if (this.bitCount < 1) {
        throw compressErr(ErrorKind.UnexpectedEof, "deflate: empty input stream" as u8*);
      }
    }

    let bfinal = this.readBits(1);
    let btype = this.readBits(2) as i32;

    if (btype == 0) {
      this.alignToByte();
      let bLen = this.readAlignedU16LE();
      let bNLen = this.readAlignedU16LE();
      if ((bLen ^ (0xFFFF as u32)) != bNLen) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: stored block length mismatch" as u8*);
      }
      this.readAlignedBytesToWindow(bLen as isize);
    } else if (btype == 1) {
      for (let i = 0; i <= 143; i += 1) setI32At(this.litLengths, i, 8);
      for (let i = 144; i <= 255; i += 1) setI32At(this.litLengths, i, 9);
      for (let i = 256; i <= 279; i += 1) setI32At(this.litLengths, i, 7);
      for (let i = 280; i <= 287; i += 1) setI32At(this.litLengths, i, 8);
      for (let i = 0; i < 32; i += 1) setI32At(this.distLengths, i, 5);
      this.litTree.build(this.litLengths, 288);
      this.distTree.build(this.distLengths, 32);
      this.decodeHuffmanBlockStream();
    } else if (btype == 2) {
      let hlit = (this.readBits(5) as i32) + 257;
      let hdist = (this.readBits(5) as i32) + 1;
      let hclen = (this.readBits(4) as i32) + 4;
      if (hlit > 286 || hdist > 30) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: invalid dynamic Huffman header counts" as u8*);
      }

      for (let i = 0; i < 19; i += 1) setI32At(this.clLengths, i, 0);
      for (let i = 0; i < hclen; i += 1) {
        setI32At(this.clLengths, codeLenOrder(i), this.readBits(3) as i32);
      }
      this.clTree.build(this.clLengths, 19);

      let total = hlit + hdist;
      let idx = 0;
      while (idx < total) {
        let sym = this.decodeSymbol(this.clTree);
        if (sym < 16) {
          setI32At(this.allLengths, idx, sym);
          idx += 1;
        } else {
          let repeatVal = 0;
          let repeatCount = 0;
          if (sym == 16) {
            if (idx == 0) {
              throw compressErr(ErrorKind.InvalidInput, "deflate: repeat code with no previous length" as u8*);
            }
            repeatVal = i32At(this.allLengths, idx - 1);
            repeatCount = 3 + (this.readBits(2) as i32);
          } else if (sym == 17) {
            repeatVal = 0;
            repeatCount = 3 + (this.readBits(3) as i32);
          } else if (sym == 18) {
            repeatVal = 0;
            repeatCount = 11 + (this.readBits(7) as i32);
          } else {
            throw compressErr(ErrorKind.InvalidInput, "deflate: invalid code length symbol" as u8*);
          }
          if (idx + repeatCount > total) {
            throw compressErr(ErrorKind.InvalidInput, "deflate: dynamic code lengths overflow" as u8*);
          }
          for (let r = 0; r < repeatCount; r += 1) {
            setI32At(this.allLengths, idx, repeatVal);
            idx += 1;
          }
        }
      }

      for (let i = 0; i < hlit; i += 1) setI32At(this.litLengths, i, i32At(this.allLengths, i));
      if (i32At(this.litLengths, 256) == 0) {
        throw compressErr(ErrorKind.InvalidInput, "deflate: missing end-of-block code" as u8*);
      }
      for (let i = 0; i < hdist; i += 1) setI32At(this.distLengths, i, i32At(this.allLengths, hlit + i));
      this.litTree.build(this.litLengths, hlit);
      this.distTree.build(this.distLengths, hdist);
      this.decodeHuffmanBlockStream();
    } else {
      throw compressErr(ErrorKind.InvalidInput, "deflate: invalid block type 3" as u8*);
    }

    if (bfinal != (0 as u32)) {
      this.done = true;
    }
    return true;
  }

  private compactWindow(): void {
    if (this.readPos < STREAM_INFLATE_COMPACT_AT) return;
    let keepStart = this.readPos - WINDOW_SIZE;
    let keepLen = this.window.len - keepStart;
    if (keepLen > 0) {
      copyBytes(this.window.data as usize, (this.window.data as usize) + (keepStart as usize), keepLen as usize);
    }
    this.window.len = keepLen;
    this.readPos -= keepStart;
  }

  read(out: u8*, len: usize): i32 throws Error {
    if (len == 0 || (out as usize) == 0) return 0;
    while (this.readPos >= this.window.len && !this.done) {
      this.compactWindow();
      let _stepped = this.stepBlock();
    }
    let avail = this.window.len - this.readPos;
    if (avail <= 0) return 0;
    let take = avail;
    if ((len as isize) < take) take = len as isize;
    copyBytes(out as usize, (this.window.data as usize) + (this.readPos as usize), take as usize);
    this.readPos += take;
    if (this.readPos >= STREAM_INFLATE_COMPACT_AT) {
      this.compactWindow();
    }
    return take as i32;
  }

  // Reads `count` byte-aligned trailing bytes after the final DEFLATE block (e.g. gzip CRC32/ISIZE).
  readTrailingBytes(dst: u8*, count: isize): bool throws Error {
    if (count <= 0) return true;
    if ((dst as usize) == 0) return false;
    this.alignToByte();
    let got: isize = 0;
    while (got < count) {
      let b = this.readAlignedByte();
      if (b < 0) return false;
      unsafe {
        dst[got] = b as u8;
      }
      got += 1;
    }
    return true;
  }
}

export class Deflate {
  static compress(data: u8*, len: isize): ByteBuffer {
    return deflateRaw(data, len);
  }

  static decompress(data: u8*, len: isize): ByteBuffer throws Error {
    return inflateRawWithLimit(data, len, DEFAULT_MAX_INFLATE_BYTES);
  }

  static decompressWithLimit(data: u8*, len: isize, maxOutputBytes: isize): ByteBuffer throws Error {
    return inflateRawWithLimit(data, len, maxOutputBytes);
  }
}
