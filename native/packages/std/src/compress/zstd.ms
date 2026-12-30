// SPDX-License-Identifier: AGPL-3.0-or-later
// Zstandard frame codec (RFC 8878) supporting Raw, RLE & Compressed blocks (Huffman literals,
// FSE sequences with repeat offsets) and XXHash-64 content checksum (`@modelscript/std/compress/zstd`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { InputStream } from "@modelscript/std/io/stream";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, fillBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { DEFAULT_MAX_INFLATE_BYTES } from "./deflate";

const ZSTD_FRAME_MAGIC: u32 = 0xFD2FB528 as u32;
export const ZSTD_BLOCK_MAX: isize = 131072; // 128 KiB per RFC 8878 §3.1.1.2.
const ZSTD_MIN_RLE_RUN_EDGE: isize = 5;
const ZSTD_MIN_RLE_RUN_MID: isize = 10;

const XXH64_PRIME1: u64 = 0x9E3779B185EBCA87 as u64;
const XXH64_PRIME2: u64 = 0xC2B2AE3D27D4EB4F as u64;
const XXH64_PRIME3: u64 = 0x165667B19E3779F9 as u64;
const XXH64_PRIME4: u64 = 0x85EBCA77C2B2AE63 as u64;
const XXH64_PRIME5: u64 = 0x27D4EB2F165667C5 as u64;

function zstdErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function byteAt(data: u8*, pos: isize): u8 {
  unsafe {
    return data[pos];
  }
}

function setByteAt(data: u8*, pos: isize, val: u8): void {
  unsafe {
    data[pos] = val;
  }
}

function ptrAdd(data: u8*, off: isize): u8* {
  unsafe {
    return ((data as usize) + (off as usize)) as u8*;
  }
}

function u16At(data: u16*, pos: isize): u16 {
  unsafe {
    return data[pos];
  }
}

function setU16At(data: u16*, pos: isize, val: u16): void {
  unsafe {
    data[pos] = val;
  }
}

function i16At(data: i16*, pos: isize): i16 {
  unsafe {
    return data[pos];
  }
}

function setI16At(data: i16*, pos: isize, val: i16): void {
  unsafe {
    data[pos] = val;
  }
}

function i32At(data: i32*, pos: isize): i32 {
  unsafe {
    return data[pos];
  }
}

function setI32At(data: i32*, pos: isize, val: i32): void {
  unsafe {
    data[pos] = val;
  }
}

function readU16LE(data: u8*, pos: isize): u32 {
  unsafe {
    return (data[pos] as u32) | ((data[pos + 1] as u32) << (8 as u32));
  }
}

function readU24LE(data: u8*, pos: isize): u32 {
  unsafe {
    return (data[pos] as u32) |
      ((data[pos + 1] as u32) << (8 as u32)) |
      ((data[pos + 2] as u32) << (16 as u32));
  }
}

function readU32LE(data: u8*, pos: isize): u32 {
  unsafe {
    return (data[pos] as u32) |
      ((data[pos + 1] as u32) << (8 as u32)) |
      ((data[pos + 2] as u32) << (16 as u32)) |
      ((data[pos + 3] as u32) << (24 as u32));
  }
}

function readU64LE(data: u8*, pos: isize): u64 {
  let lo = readU32LE(data, pos) as u64;
  let hi = readU32LE(data, pos + 4) as u64;
  return lo | (hi << (32 as u64));
}

function writeU16LE(buf: ByteBuffer, v: u32): void {
  buf.writeByte((v & (255 as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (255 as u32)) as i32);
}

function writeU24LE(buf: ByteBuffer, v: u32): void {
  buf.writeByte((v & (255 as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (16 as u32)) & (255 as u32)) as i32);
}

function writeU32LE(buf: ByteBuffer, v: u32): void {
  buf.writeByte((v & (255 as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (16 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (24 as u32)) & (255 as u32)) as i32);
}

function rotl64(x: u64, r: u64): u64 {
  return (x << r) | (x >> ((64 as u64) - r));
}

function xxh64Round(acc: u64, input: u64): u64 {
  return rotl64(acc + input * XXH64_PRIME2, 31 as u64) * XXH64_PRIME1;
}

function xxh64MergeRound(acc: u64, val: u64): u64 {
  let v = xxh64Round(0 as u64, val);
  let a = acc ^ v;
  return a * XXH64_PRIME1 + XXH64_PRIME4;
}

function xxHash64(data: u8*, len: isize, seed: u64): u64 {
  let actualLen: isize = len if (data as usize) != 0 && len > 0 else 0;
  let pos: isize = 0;
  let h: u64 = 0 as u64;

  if (actualLen >= 32) {
    let v1 = seed + XXH64_PRIME1 + XXH64_PRIME2;
    let v2 = seed + XXH64_PRIME2;
    let v3 = seed;
    let v4 = seed - XXH64_PRIME1;
    let limit = actualLen - 32;
    while (pos <= limit) {
      v1 = xxh64Round(v1, readU64LE(data, pos));
      v2 = xxh64Round(v2, readU64LE(data, pos + 8));
      v3 = xxh64Round(v3, readU64LE(data, pos + 16));
      v4 = xxh64Round(v4, readU64LE(data, pos + 24));
      pos += 32;
    }
    h = rotl64(v1, 1 as u64) +
      rotl64(v2, 7 as u64) +
      rotl64(v3, 12 as u64) +
      rotl64(v4, 18 as u64);
    h = xxh64MergeRound(h, v1);
    h = xxh64MergeRound(h, v2);
    h = xxh64MergeRound(h, v3);
    h = xxh64MergeRound(h, v4);
  } else {
    h = seed + XXH64_PRIME5;
  }

  h = h + (actualLen as u64);

  while (pos + 8 <= actualLen) {
    let k1 = xxh64Round(0 as u64, readU64LE(data, pos));
    h = rotl64(h ^ k1, 27 as u64) * XXH64_PRIME1 + XXH64_PRIME4;
    pos += 8;
  }
  while (pos + 4 <= actualLen) {
    h = rotl64(h ^ ((readU32LE(data, pos) as u64) * XXH64_PRIME1), 23 as u64) * XXH64_PRIME2 + XXH64_PRIME3;
    pos += 4;
  }
  while (pos < actualLen) {
    h = rotl64(h ^ ((byteAt(data, pos) as u64) * XXH64_PRIME5), 11 as u64) * XXH64_PRIME1;
    pos += 1;
  }

  h = h ^ (h >> (33 as u64));
  h = h * XXH64_PRIME2;
  h = h ^ (h >> (29 as u64));
  h = h * XXH64_PRIME3;
  h = h ^ (h >> (32 as u64));
  return h;
}

function zstdContentChecksum(data: u8*, len: isize): u32 {
  return (xxHash64(data, len, 0 as u64) & (0xFFFFFFFF as u64)) as u32;
}

function writeBlockHeader(out: ByteBuffer, lastBlock: bool, blockType: u32, blockSize: isize): void {
  let lb: u32 = (1 as u32) if lastBlock else (0 as u32);
  let header = lb | (blockType << (1 as u32)) | ((blockSize as u32) << (3 as u32));
  writeU24LE(out, header);
}

// ---------- RFC 8878 LZ77 + Predefined FSE Block Encoder ----------

const ZSTD_ENC_HASH_BITS: i32 = 12;
const ZSTD_ENC_HASH_SIZE: isize = 4096; // 1 << 12
const ZSTD_ENC_HASH_MASK: u32 = 4095 as u32;
const ZSTD_ENC_MIN_MATCH: isize = 4;

class ZstdFwdBitWriter {
  buf: ByteBuffer;
  bitBuf: u64;
  bitCount: i32;

  constructor(initCap: isize) {
    this.buf = new ByteBuffer(initCap);
    this.bitBuf = 0 as u64;
    this.bitCount = 0;
  }

  writeBits(val: u32, n: i32): void {
    if (n <= 0) return;
    let mask: u64 = (0xFFFFFFFF as u64) if n >= 32 else (((1 as u64) << (n as u64)) - (1 as u64));
    this.bitBuf = this.bitBuf | (((val as u64) & mask) << (this.bitCount as u64));
    this.bitCount += n;
    while (this.bitCount >= 8) {
      this.buf.writeByte((this.bitBuf & (0xFF as u64)) as i32);
      this.bitBuf = this.bitBuf >> (8 as u64);
      this.bitCount -= 8;
    }
  }

  finish(): void {
    // Write RFC 8878 sentinel bit `1` and flush remaining byte.
    this.bitBuf = this.bitBuf | ((1 as u64) << (this.bitCount as u64));
    this.bitCount += 1;
    while (this.bitCount > 0) {
      this.buf.writeByte((this.bitBuf & (0xFF as u64)) as i32);
      this.bitBuf = this.bitBuf >> (8 as u64);
      this.bitCount -= 8;
    }
  }
}

function zstdHash4(src: u8*, pos: isize): isize {
  let v = readU32LE(src, pos);
  return (((v * (2654435761 as u32)) >> ((32 - ZSTD_ENC_HASH_BITS) as u32)) & ZSTD_ENC_HASH_MASK) as isize;
}

function encodeLlCode(ll: u32, outExtra: u32*): i32 {
  if (ll <= (15 as u32)) {
    unsafe { outExtra[0] = 0 as u32; }
    return ll as i32;
  }
  let code: i32 = 16;
  while (code < ZSTD_LL_MAX_SYM && ll >= llBaseline(code + 1)) {
    code += 1;
  }
  unsafe { outExtra[0] = ll - llBaseline(code); }
  return code;
}

function encodeMlCode(ml: u32, outExtra: u32*): i32 {
  if (ml <= (34 as u32)) {
    unsafe { outExtra[0] = 0 as u32; }
    return (ml - (3 as u32)) as i32;
  }
  let code: i32 = 32;
  while (code < ZSTD_ML_MAX_SYM && ml >= mlBaseline(code + 1)) {
    code += 1;
  }
  unsafe { outExtra[0] = ml - mlBaseline(code); }
  return code;
}

function encodeOfCode(ofVal: u32, outExtra: u32*): i32 {
  let code = highestBit32(ofVal);
  unsafe { outExtra[0] = ofVal - ((1 as u32) << (code as u32)); }
  return code;
}

function firstFseStateForSym(tbl: FseTable, sym: i32): i32 {
  let tableSize = 1 << tbl.tableLog;
  for (let s: i32 = 0; s < tableSize; s += 1) {
    if ((byteAt(tbl.symbol, s) as i32) == sym) return s;
  }
  return 0;
}

function findFsePrevState(tbl: FseTable, sym: i32, nextState: i32, outBits: i32*): i32 {
  let tableSize = 1 << tbl.tableLog;
  for (let s: i32 = 0; s < tableSize; s += 1) {
    if ((byteAt(tbl.symbol, s) as i32) == sym) {
      let base = u16At(tbl.baseline, s) as i32;
      let nb = byteAt(tbl.numBits, s) as i32;
      let span = 1 << nb;
      if (nextState >= base && nextState < base + span) {
        unsafe { outBits[0] = nextState - base; }
        return s;
      }
    }
  }
  return -1;
}

function buildPredefinedEncoderTables(llTable: FseTable, ofTable: FseTable, mlTable: FseTable): bool {
  let normBuf: i16* = 0 as i16*;
  unsafe { normBuf = alloc(128) as i16*; }
  try {
    for (let i: i32 = 0; i <= 35; i += 1) setI16At(normBuf, i, llDefaultNorm(i) as i16);
    llTable.build(normBuf, 35, 6);
    for (let i: i32 = 0; i <= 28; i += 1) setI16At(normBuf, i, ofDefaultNorm(i) as i16);
    ofTable.build(normBuf, 28, 5);
    for (let i: i32 = 0; i <= 52; i += 1) setI16At(normBuf, i, mlDefaultNorm(i) as i16);
    mlTable.build(normBuf, 52, 6);
    return true;
  } catch (_e) {
    return false;
  }
}

function encodeHufStream(data: u8*, start: isize, len: isize, code: u16*, nb: u8*): ByteBuffer {
  let bw = new ZstdFwdBitWriter(len + 8);
  for (let i: isize = start + len - 1; i >= start; i -= 1) {
    let sym = byteAt(data, i) as isize;
    let bits: i32 = 0;
    let c: u32 = 0 as u32;
    unsafe {
      bits = nb[sym] as i32;
      c = code[sym] as u32;
    }
    bw.writeBits(c, bits);
  }
  bw.finish();
  return bw.buf;
}

// Encodes literals using RFC 8878 §3.1.1.3.1.2 Huffman-compressed literals with direct 4-bit weights.
// Returns `null` if raw literals would be smaller or symbols exceed 0..127.
function encodeHuffmanLiterals(litData: u8*, litLen: isize): ByteBuffer? {
  if (litLen < 64 || litLen > ZSTD_BLOCK_MAX) return null;

  let freq: u32* = 0 as u32*;
  let bl: i32* = 0 as i32*;
  let weights: u8* = 0 as u8*;
  let code: u16* = 0 as u16*;
  let nb: u8* = 0 as u8*;
  let rankCount: i32* = 0 as i32*;
  let rankStart: i32* = 0 as i32*;
  unsafe {
    freq = alloc(256 * 4) as u32*;
    zeroBytes(freq as usize, 256 * 4);
    bl = alloc(256 * 4) as i32*;
    zeroBytes(bl as usize, 256 * 4);
    weights = alloc(256) as u8*;
    zeroBytes(weights as usize, 256);
    code = alloc(256 * 2) as u16*;
    zeroBytes(code as usize, 256 * 2);
    nb = alloc(256) as u8*;
    zeroBytes(nb as usize, 256);
    rankCount = alloc(16 * 4) as i32*;
    zeroBytes(rankCount as usize, 16 * 4);
    rankStart = alloc(16 * 4) as i32*;
    zeroBytes(rankStart as usize, 16 * 4);
  }

  let maxSym: i32 = -1;
  for (let i: isize = 0; i < litLen; i += 1) {
    let s = byteAt(litData, i) as i32;
    if (s > maxSym) maxSym = s;
    unsafe {
      freq[s as isize] = freq[s as isize] + (1 as u32);
    }
  }
  // Keep direct 4-bit weights header (`hb = 127 + maxSym <= 254`, maxSym <= 127).
  if (maxSym < 1 || maxSym > 127) return null;

  let activeSyms: i32* = 0 as i32*;
  let nodeFreq: u64* = 0 as u64*;
  let nodeLeft: i32* = 0 as i32*;
  let nodeRight: i32* = 0 as i32*;
  let nodeUsed: u8* = 0 as u8*;
  let nodeDepth: i32* = 0 as i32*;
  let maxNodes: isize = 260;
  unsafe {
    activeSyms = alloc(128 * 4) as i32*;
    nodeFreq = alloc((maxNodes * 8) as usize) as u64*;
    nodeLeft = alloc((maxNodes * 4) as usize) as i32*;
    nodeRight = alloc((maxNodes * 4) as usize) as i32*;
    nodeUsed = alloc(maxNodes as usize) as u8*;
    zeroBytes(nodeUsed as usize, maxNodes as usize);
    nodeDepth = alloc((maxNodes * 4) as usize) as i32*;
    zeroBytes(nodeDepth as usize, (maxNodes * 4) as usize);
  }

  let distinct: isize = 0;
  for (let s: i32 = 0; s <= maxSym; s += 1) {
    let f: u32 = 0 as u32;
    unsafe { f = freq[s as isize]; }
    if (f > (0 as u32)) {
      unsafe {
        activeSyms[distinct] = s;
        nodeFreq[distinct] = f as u64;
        nodeLeft[distinct] = -1;
        nodeRight[distinct] = -1;
      }
      distinct += 1;
    }
  }
  if (distinct < 2) return null;

  // Build Huffman tree via O(K^2) two-minimum merge (K <= 128).
  let numNodes = distinct;
  let remaining = distinct;
  while (remaining > 1) {
    let min1: isize = -1;
    let min2: isize = -1;
    for (let i: isize = 0; i < numNodes; i += 1) {
      let used: u8 = 0u8;
      unsafe { used = nodeUsed[i]; }
      if (used != 0u8) continue;
      let fi: u64 = 0 as u64;
      unsafe { fi = nodeFreq[i]; }
      if (min1 < 0) {
        min1 = i;
      } else {
        let f1: u64 = 0 as u64;
        unsafe { f1 = nodeFreq[min1]; }
        if (fi < f1) {
          min2 = min1;
          min1 = i;
        } else if (min2 < 0) {
          min2 = i;
        } else {
          let f2: u64 = 0 as u64;
          unsafe { f2 = nodeFreq[min2]; }
          if (fi < f2) min2 = i;
        }
      }
    }
    if (min1 < 0 || min2 < 0 || numNodes >= maxNodes) return null;
    unsafe {
      nodeUsed[min1] = 1u8;
      nodeUsed[min2] = 1u8;
      nodeFreq[numNodes] = nodeFreq[min1] + nodeFreq[min2];
      nodeLeft[numNodes] = min1 as i32;
      nodeRight[numNodes] = min2 as i32;
    }
    numNodes += 1;
    remaining -= 1;
  }

  // Compute depths iteratively from root (numNodes - 1) down to leaves.
  for (let i: isize = numNodes - 1; i >= distinct; i -= 1) {
    let d: i32 = 0;
    let l: i32 = -1;
    let r: i32 = -1;
    unsafe {
      d = nodeDepth[i];
      l = nodeLeft[i];
      r = nodeRight[i];
      if (l >= 0) nodeDepth[l as isize] = d + 1;
      if (r >= 0) nodeDepth[r as isize] = d + 1;
    }
  }

  let maxBits: i32 = 0;
  for (let i: isize = 0; i < distinct; i += 1) {
    let d: i32 = 0;
    let sym: i32 = 0;
    unsafe {
      d = nodeDepth[i];
      sym = activeSyms[i];
      if (d < 1) d = 1;
      if (d > ZSTD_HUF_MAX_BITS) d = ZSTD_HUF_MAX_BITS;
      bl[sym as isize] = d;
    }
    if (d > maxBits) maxBits = d;
  }
  if (maxBits < 1 || maxBits > ZSTD_HUF_MAX_BITS) return null;

  // Balance Kraft sum == (1 << maxBits) after any clamping to ZSTD_HUF_MAX_BITS.
  let target: i32 = 1 << maxBits;
  let kraft: i32 = 0;
  for (let s: i32 = 0; s <= maxSym; s += 1) {
    let l: i32 = 0;
    unsafe { l = bl[s as isize]; }
    if (l > 0) kraft += 1 << (maxBits - l);
  }
  let guard: i32 = 0;
  while (kraft > target && guard < 1024) {
    guard += 1;
    // Lengthen the highest-length symbol strictly below maxBits (preferring lowest freq).
    let pick: i32 = -1;
    let pickFreq: u32 = 0xFFFFFFFF as u32;
    for (let s: i32 = 0; s <= maxSym; s += 1) {
      let l: i32 = 0;
      let f: u32 = 0 as u32;
      unsafe {
        l = bl[s as isize];
        f = freq[s as isize];
      }
      if (l > 0 && l < maxBits && f < pickFreq) {
        pick = s;
        pickFreq = f;
      }
    }
    if (pick < 0) return null;
    let oldL: i32 = 0;
    unsafe { oldL = bl[pick as isize]; }
    kraft -= 1 << (maxBits - oldL - 1);
    unsafe { bl[pick as isize] = oldL + 1; }
  }
  guard = 0;
  while (kraft < target && guard < 1024) {
    guard += 1;
    let deficit = target - kraft;
    let pick: i32 = -1;
    let pickFreq: u32 = 0 as u32;
    for (let s: i32 = 0; s <= maxSym; s += 1) {
      let l: i32 = 0;
      let f: u32 = 0 as u32;
      unsafe {
        l = bl[s as isize];
        f = freq[s as isize];
      }
      if (l > 1) {
        let delta = 1 << (maxBits - l);
        if (delta <= deficit && f >= pickFreq) {
          pick = s;
          pickFreq = f;
        }
      }
    }
    if (pick < 0) return null;
    let oldL: i32 = 0;
    unsafe { oldL = bl[pick as isize]; }
    kraft += 1 << (maxBits - oldL);
    unsafe { bl[pick as isize] = oldL - 1; }
  }
  if (kraft != target) return null;

  // Ensure maxSym has weight > 0 (guaranteed since freq[maxSym] > 0) and convert bit lengths to weights.
  for (let s: i32 = 0; s <= maxSym; s += 1) {
    let l: i32 = 0;
    unsafe { l = bl[s as isize]; }
    if (l > 0) {
      let w = maxBits + 1 - l;
      if (w < 1 || w > ZSTD_HUF_MAX_BITS) return null;
      unsafe {
        weights[s as isize] = w as u8;
        rankCount[w as isize] = rankCount[w as isize] + 1;
      }
    }
  }
  unsafe { rankStart[1] = 0; }
  for (let w: i32 = 1; w <= maxBits; w += 1) {
    let span: i32 = 1 << (w - 1);
    unsafe {
      rankStart[(w + 1) as isize] = rankStart[w as isize] + rankCount[w as isize] * span;
    }
  }
  let layoutSum: i32 = 0;
  unsafe { layoutSum = rankStart[(maxBits + 1) as isize]; }
  if (layoutSum != target) return null;

  for (let s: i32 = 0; s <= maxSym; s += 1) {
    let w: i32 = 0;
    unsafe { w = weights[s as isize] as i32; }
    if (w > 0) {
      let bits = maxBits + 1 - w;
      let span: i32 = 1 << (w - 1);
      unsafe {
        let idx = rankStart[w as isize];
        code[s as isize] = (idx >> (w - 1)) as u16;
        nb[s as isize] = bits as u8;
        rankStart[w as isize] = idx + span;
      }
    }
  }

  // Direct 4-bit weights header for symbols 0..maxSym-1 (decoder deduces w[maxSym]).
  let numWritten = maxSym; // last symbol omitted
  let weightBytes = (numWritten + 1) >> 1;
  let treeHdr = new ByteBuffer(1 + weightBytes);
  treeHdr.writeByte(127 + numWritten);
  for (let i: i32 = 0; i < weightBytes; i += 1) {
    let idx0 = i * 2;
    let w0: i32 = 0;
    let w1: i32 = 0;
    unsafe {
      w0 = weights[idx0 as isize] as i32;
      if (idx0 + 1 < numWritten) w1 = weights[(idx0 + 1) as isize] as i32;
    }
    treeHdr.writeByte(((w0 & 0x0F) << 4) | (w1 & 0x0F));
  }

  let rawHdrLen: isize = 3;
  if (litLen < 32) rawHdrLen = 1;
  else if (litLen < 4096) rawHdrLen = 2;
  let rawTotal = rawHdrLen + litLen;

  if (litLen < 1024) {
    // Single-stream compressed literals (sizeFmt = 0, 3-byte header).
    let s1 = encodeHufStream(litData, 0, litLen, code, nb);
    let compSize = treeHdr.len + s1.len;
    if (compSize >= 1024 || 3 + compSize >= rawTotal) return null;
    let out = new ByteBuffer(3 + compSize);
    let v = (litLen as u32) | ((compSize as u32) << (10 as u32));
    out.writeByte((2 | (((v & (0x0F as u32)) << (4 as u32)) as i32)) & 0xFF);
    out.writeByte(((v >> (4 as u32)) & (0xFF as u32)) as i32);
    out.writeByte(((v >> (12 as u32)) & (0xFF as u32)) as i32);
    out.writeBytes(treeHdr.data, treeHdr.len);
    out.writeBytes(s1.data, s1.len);
    return out;
  }

  // 4-stream compressed literals (RFC 8878 §3.1.1.3.1.2).
  let seg = (litLen + 3) >> 2;
  let s1 = encodeHufStream(litData, 0, seg, code, nb);
  let s2 = encodeHufStream(litData, seg, seg, code, nb);
  let s3 = encodeHufStream(litData, seg * 2, seg, code, nb);
  let s4Len = litLen - seg * 3;
  let s4 = encodeHufStream(litData, seg * 3, s4Len, code, nb);
  if (s1.len > 65535 || s2.len > 65535 || s3.len > 65535) return null;
  let compSize = treeHdr.len + 6 + s1.len + s2.len + s3.len + s4.len;
  let hdrSize: isize = 4;
  if (litLen >= 16384 || compSize >= 16384) hdrSize = 5;
  if (hdrSize + compSize >= rawTotal) return null;

  let out = new ByteBuffer(hdrSize + compSize);
  if (hdrSize == 4) {
    // sizeFmt = 2 (14-bit regenSize, 14-bit compSize)
    let v = (litLen as u32) | ((compSize as u32) << (14 as u32));
    out.writeByte((2 | (2 << 2) | (((v & (0x0F as u32)) << (4 as u32)) as i32)) & 0xFF);
    out.writeByte(((v >> (4 as u32)) & (0xFF as u32)) as i32);
    out.writeByte(((v >> (12 as u32)) & (0xFF as u32)) as i32);
    out.writeByte(((v >> (20 as u32)) & (0xFF as u32)) as i32);
  } else {
    // sizeFmt = 3 (18-bit regenSize, 18-bit compSize)
    let v0 = (litLen as u32) | (((compSize as u32) & (0x3FF as u32)) << (18 as u32));
    out.writeByte((2 | (3 << 2) | (((v0 & (0x0F as u32)) << (4 as u32)) as i32)) & 0xFF);
    out.writeByte(((v0 >> (4 as u32)) & (0xFF as u32)) as i32);
    out.writeByte(((v0 >> (12 as u32)) & (0xFF as u32)) as i32);
    out.writeByte(((v0 >> (20 as u32)) & (0xFF as u32)) as i32);
    out.writeByte(((compSize >> 10) & 0xFF) as i32);
  }
  out.writeBytes(treeHdr.data, treeHdr.len);
  writeU16LE(out, s1.len as u32);
  writeU16LE(out, s2.len as u32);
  writeU16LE(out, s3.len as u32);
  out.writeBytes(s1.data, s1.len);
  out.writeBytes(s2.data, s2.len);
  out.writeBytes(s3.data, s3.len);
  out.writeBytes(s4.data, s4.len);
  return out;
}

function encodeCompressedBlock(
  src: u8*,
  blockStart: isize,
  blockLen: isize,
  llTable: FseTable,
  ofTable: FseTable,
  mlTable: FseTable,
): ByteBuffer? {
  if (blockLen < 16) return null;

  let basePtr = ptrAdd(src, blockStart);
  let hashTable: i32* = 0 as i32*;
  let maxSeqs: isize = (blockLen / ZSTD_ENC_MIN_MATCH) + 1;
  let seqLl: u32* = 0 as u32*;
  let seqMl: u32* = 0 as u32*;
  let seqOf: u32* = 0 as u32*;
  let extraTmp: u32* = 0 as u32*;
  let bitsTmp: i32* = 0 as i32*;
  unsafe {
    hashTable = alloc((ZSTD_ENC_HASH_SIZE * 4) as usize) as i32*;
    for (let h: isize = 0; h < ZSTD_ENC_HASH_SIZE; h += 1) hashTable[h] = -1;
    seqLl = alloc((maxSeqs * 4) as usize) as u32*;
    seqMl = alloc((maxSeqs * 4) as usize) as u32*;
    seqOf = alloc((maxSeqs * 4) as usize) as u32*;
    extraTmp = alloc(4) as u32*;
    bitsTmp = alloc(4) as i32*;
  }

  let literals = new ByteBuffer(blockLen);
  let seqCount: isize = 0;
  let anchor: isize = 0;
  let pos: isize = 0;
  let limit = blockLen - ZSTD_ENC_MIN_MATCH;

  while (pos <= limit) {
    let h = zstdHash4(basePtr, pos);
    let cand = i32At(hashTable, h) as isize;
    setI32At(hashTable, h, pos as i32);

    if (cand >= 0 && cand < pos && (pos - cand) <= ZSTD_BLOCK_MAX) {
      if (readU32LE(basePtr, cand) == readU32LE(basePtr, pos)) {
        let mlen: isize = 4;
        let maxLen = blockLen - pos;
        while (mlen < maxLen && byteAt(basePtr, cand + mlen) == byteAt(basePtr, pos + mlen)) {
          mlen += 1;
        }
        let dist = pos - cand;
        let ofVal = (dist as u32) + (3 as u32);
        // Ensure ofVal fits in predefined OF table (max sym 28 => < 2^29).
        if (ofVal < (0x20000000 as u32) && seqCount < maxSeqs) {
          let litLen = pos - anchor;
          if (litLen > 0) {
            literals.writeBytes(ptrAdd(basePtr, anchor), litLen);
          }
          unsafe {
            seqLl[seqCount] = litLen as u32;
            seqMl[seqCount] = mlen as u32;
            seqOf[seqCount] = ofVal;
          }
          seqCount += 1;
          pos += mlen;
          anchor = pos;
          if (pos - 1 <= limit) {
            let hp = zstdHash4(basePtr, pos - 1);
            setI32At(hashTable, hp, (pos - 1) as i32);
          }
          continue;
        }
      }
    }
    pos += 1;
  }

  if (seqCount == 0) return null;
  if (anchor < blockLen) {
    literals.writeBytes(ptrAdd(basePtr, anchor), blockLen - anchor);
  }
  if (literals.len + 12 >= blockLen) return null;

  // Allocate sequence symbol / extra / FSE-transition arrays.
  let llCodes: u8* = 0 as u8*;
  let mlCodes: u8* = 0 as u8*;
  let ofCodes: u8* = 0 as u8*;
  let llExtras: u32* = 0 as u32*;
  let mlExtras: u32* = 0 as u32*;
  let ofExtras: u32* = 0 as u32*;
  let llUpdVal: u16* = 0 as u16*;
  let mlUpdVal: u16* = 0 as u16*;
  let ofUpdVal: u16* = 0 as u16*;
  let llUpdNb: u8* = 0 as u8*;
  let mlUpdNb: u8* = 0 as u8*;
  let ofUpdNb: u8* = 0 as u8*;
  unsafe {
    llCodes = alloc(seqCount as usize) as u8*;
    mlCodes = alloc(seqCount as usize) as u8*;
    ofCodes = alloc(seqCount as usize) as u8*;
    llExtras = alloc((seqCount * 4) as usize) as u32*;
    mlExtras = alloc((seqCount * 4) as usize) as u32*;
    ofExtras = alloc((seqCount * 4) as usize) as u32*;
    llUpdVal = alloc((seqCount * 2) as usize) as u16*;
    mlUpdVal = alloc((seqCount * 2) as usize) as u16*;
    ofUpdVal = alloc((seqCount * 2) as usize) as u16*;
    llUpdNb = alloc(seqCount as usize) as u8*;
    mlUpdNb = alloc(seqCount as usize) as u8*;
    ofUpdNb = alloc(seqCount as usize) as u8*;
  }

  for (let i: isize = 0; i < seqCount; i += 1) {
    let llv: u32 = 0 as u32;
    let mlv: u32 = 0 as u32;
    let ofv: u32 = 0 as u32;
    unsafe {
      llv = seqLl[i];
      mlv = seqMl[i];
      ofv = seqOf[i];
    }
    let lex: u32 = 0 as u32;
    let lc = encodeLlCode(llv, extraTmp);
    unsafe { lex = extraTmp[0]; }
    let mex: u32 = 0 as u32;
    let mc = encodeMlCode(mlv, extraTmp);
    unsafe { mex = extraTmp[0]; }
    let oex: u32 = 0 as u32;
    let oc = encodeOfCode(ofv, extraTmp);
    unsafe { oex = extraTmp[0]; }
    if (lc < 0 || lc > ZSTD_LL_MAX_SYM || mc < 0 || mc > ZSTD_ML_MAX_SYM || oc < 0 || oc > 28) {
      return null;
    }
    unsafe {
      llCodes[i] = lc as u8;
      mlCodes[i] = mc as u8;
      ofCodes[i] = oc as u8;
      llExtras[i] = lex;
      mlExtras[i] = mex;
      ofExtras[i] = oex;
    }
  }

  // Backward FSE state pass.
  let last = seqCount - 1;
  let llState = firstFseStateForSym(llTable, byteAt(llCodes, last) as i32);
  let mlState = firstFseStateForSym(mlTable, byteAt(mlCodes, last) as i32);
  let ofState = firstFseStateForSym(ofTable, byteAt(ofCodes, last) as i32);

  for (let i: isize = last - 1; i >= 0; i -= 1) {
    let llPrev = findFsePrevState(llTable, byteAt(llCodes, i) as i32, llState, bitsTmp);
    if (llPrev < 0) return null;
    let llBits: i32 = 0;
    unsafe { llBits = bitsTmp[0]; }
    setU16At(llUpdVal, i, llBits as u16);
    setByteAt(llUpdNb, i, byteAt(llTable.numBits, llPrev));
    llState = llPrev;

    let mlPrev = findFsePrevState(mlTable, byteAt(mlCodes, i) as i32, mlState, bitsTmp);
    if (mlPrev < 0) return null;
    let mlBits: i32 = 0;
    unsafe { mlBits = bitsTmp[0]; }
    setU16At(mlUpdVal, i, mlBits as u16);
    setByteAt(mlUpdNb, i, byteAt(mlTable.numBits, mlPrev));
    mlState = mlPrev;

    let ofPrev = findFsePrevState(ofTable, byteAt(ofCodes, i) as i32, ofState, bitsTmp);
    if (ofPrev < 0) return null;
    let ofBits: i32 = 0;
    unsafe { ofBits = bitsTmp[0]; }
    setU16At(ofUpdVal, i, ofBits as u16);
    setByteAt(ofUpdNb, i, byteAt(ofTable.numBits, ofPrev));
    ofState = ofPrev;
  }

  // Build compressed block body.
  let blockOut = new ByteBuffer(literals.len + seqCount * 6 + 16);

  // 1. Literals section: prefer Huffman-compressed literals when smaller, else Raw (type 0).
  let litLen = literals.len;
  let hufLits = encodeHuffmanLiterals(literals.data, litLen);
  if (hufLits != null) {
    blockOut.writeBytes(hufLits.data, hufLits.len);
  } else {
    if (litLen < 32) {
      blockOut.writeByte((litLen << 3) as i32);
    } else if (litLen < 4096) {
      blockOut.writeByte((0x04 | ((litLen & 0x0F) << 4)) as i32);
      blockOut.writeByte((litLen >> 4) as i32);
    } else {
      blockOut.writeByte((0x0C | ((litLen & 0x0F) << 4)) as i32);
      blockOut.writeByte(((litLen >> 4) & 0xFF) as i32);
      blockOut.writeByte((litLen >> 12) as i32);
    }
    if (litLen > 0) {
      blockOut.writeBytes(literals.data, litLen);
    }
  }

  // 2. Sequence count header.
  if (seqCount < 128) {
    blockOut.writeByte(seqCount as i32);
  } else if (seqCount < 0x7F00) {
    blockOut.writeByte((((seqCount >> 8) + 128) & 0xFF) as i32);
    blockOut.writeByte((seqCount & 0xFF) as i32);
  } else {
    let rem = seqCount - 0x7F00;
    blockOut.writeByte(255);
    blockOut.writeByte((rem & 0xFF) as i32);
    blockOut.writeByte(((rem >> 8) & 0xFF) as i32);
  }

  // 3. Sequences compression modes byte: 0x00 = predefined LL/OF/ML FSE tables.
  blockOut.writeByte(0x00);

  // 4. Reverse-ordered sequence bitstream.
  let bw = new ZstdFwdBitWriter(seqCount * 6 + 16);
  for (let i: isize = last; i >= 0; i -= 1) {
    if (i < last) {
      bw.writeBits(u16At(ofUpdVal, i) as u32, byteAt(ofUpdNb, i) as i32);
      bw.writeBits(u16At(mlUpdVal, i) as u32, byteAt(mlUpdNb, i) as i32);
      bw.writeBits(u16At(llUpdVal, i) as u32, byteAt(llUpdNb, i) as i32);
    }
    let lc = byteAt(llCodes, i) as i32;
    let mc = byteAt(mlCodes, i) as i32;
    let oc = byteAt(ofCodes, i) as i32;
    let lex: u32 = 0 as u32;
    let mex: u32 = 0 as u32;
    let oex: u32 = 0 as u32;
    unsafe {
      lex = llExtras[i];
      mex = mlExtras[i];
      oex = ofExtras[i];
    }
    bw.writeBits(lex, llExtraBits(lc));
    bw.writeBits(mex, mlExtraBits(mc));
    bw.writeBits(oex, oc);
  }
  bw.writeBits(mlState as u32, 6);
  bw.writeBits(ofState as u32, 5);
  bw.writeBits(llState as u32, 6);
  bw.finish();

  blockOut.writeBytes(bw.buf.data, bw.buf.len);
  if (blockOut.len >= blockLen) return null;
  return blockOut;
}

// Encodes input into a valid RFC 8878 Zstandard frame using single-segment content size,
// Raw, RLE & Compressed (LZ77 + predefined FSE) blocks, and XXH64 content checksum.
export function zstdCompress(src: u8*, srcLen: isize): ByteBuffer {
  let actualLen: isize = srcLen if (src as usize) != 0 && srcLen > 0 else 0;
  let estCap = actualLen + 24;
  if (estCap > 4096) estCap = 4096;
  if (estCap < 32) estCap = 32;
  let out = new ByteBuffer(estCap);

  // Magic number (0xFD2FB528 LE).
  writeU32LE(out, ZSTD_FRAME_MAGIC);

  // Frame Header Descriptor: Single_Segment_Flag=1 (0x20), Content_Checksum_Flag=1 (0x04),
  // Dictionary_ID_Flag=0, Reserved=0, Unused=0.
  if (actualLen <= 255) {
    // FCS_Flag=0 with Single_Segment=1 => 1-byte Frame_Content_Size.
    out.writeByte(0x24);
    out.writeByte(actualLen as i32);
  } else if (actualLen <= 65791) {
    // FCS_Flag=1 => 2-byte LE Frame_Content_Size storing (size - 256).
    out.writeByte(0x64);
    writeU16LE(out, (actualLen - 256) as u32);
  } else {
    // FCS_Flag=2 => 4-byte LE Frame_Content_Size.
    out.writeByte(0xA4);
    writeU32LE(out, actualLen as u32);
  }

  if (actualLen == 0) {
    // Single empty Raw block with Last_Block=1.
    writeBlockHeader(out, true, 0 as u32, 0);
  } else {
    let llTable = new FseTable();
    let ofTable = new FseTable();
    let mlTable = new FseTable();
    let hasEncTables = buildPredefinedEncoderTables(llTable, ofTable, mlTable);

    let pos: isize = 0;
    while (pos < actualLen) {
      let chunkLen = actualLen - pos;
      if (chunkLen > ZSTD_BLOCK_MAX) chunkLen = ZSTD_BLOCK_MAX;
      let isLast = (pos + chunkLen) >= actualLen;

      // Fast path: uniform chunk -> RLE block when >= 4 bytes.
      let b0 = byteAt(src, pos);
      let allSame = chunkLen >= 4;
      if (allSame) {
        for (let k: isize = 1; k < chunkLen; k += 1) {
          if (byteAt(src, pos + k) != b0) {
            allSame = false;
            break;
          }
        }
      }

      if (allSame) {
        writeBlockHeader(out, isLast, 1 as u32, chunkLen);
        out.writeByte(b0 as i32);
      } else {
        let compressed: ByteBuffer? = null;
        if (hasEncTables) {
          compressed = encodeCompressedBlock(src, pos, chunkLen, llTable, ofTable, mlTable);
        }
        if (compressed != null) {
          writeBlockHeader(out, isLast, 2 as u32, compressed.len);
          out.writeBytes(compressed.data, compressed.len);
        } else {
          writeBlockHeader(out, isLast, 0 as u32, chunkLen);
          out.writeBytes(ptrAdd(src, pos), chunkLen);
        }
      }
      pos += chunkLen;
    }
  }

// Optional 4-byte content checksum (low 32 bits of XXH64 with seed 0).
  writeU32LE(out, zstdContentChecksum(src, actualLen));
  return out;
}

// Writes a 6-byte streaming RFC 8878 Zstandard frame header (unknown content size,
// no checksum, 128 KiB window descriptor 0x38).
export function zstdWriteStreamHeader(out: ByteBuffer): void {
  writeU32LE(out, ZSTD_FRAME_MAGIC);
  out.writeByte(0x00); // FHD: non-single-segment, no checksum, no dict ID, unknown FCS
  out.writeByte(0x38); // Window_Descriptor: 1 << (10 + 7) = 128 KiB
}

// Encodes a single RFC 8878 block (0..ZSTD_BLOCK_MAX bytes) using RLE, LZ77 + predefined FSE,
// or Raw fallback, prefixed with its 3-byte block header.
export function zstdEncodeBlock(src: u8*, len: isize, isLast: bool): ByteBuffer {
  let actualLen: isize = len if (src as usize) != 0 && len > 0 else 0;
  if (actualLen > ZSTD_BLOCK_MAX) actualLen = ZSTD_BLOCK_MAX;
  let out = new ByteBuffer(actualLen + 3);
  if (actualLen == 0) {
    writeBlockHeader(out, isLast, 0 as u32, 0);
    return out;
  }

  let b0 = byteAt(src, 0);
  let allSame = actualLen >= 4;
  if (allSame) {
    for (let k: isize = 1; k < actualLen; k += 1) {
      if (byteAt(src, k) != b0) {
        allSame = false;
        break;
      }
    }
  }
  if (allSame) {
    writeBlockHeader(out, isLast, 1 as u32, actualLen);
    out.writeByte(b0 as i32);
    return out;
  }

  let llTable = new FseTable();
  let ofTable = new FseTable();
  let mlTable = new FseTable();
  let hasEncTables = buildPredefinedEncoderTables(llTable, ofTable, mlTable);
  let compressed: ByteBuffer? = null;
  if (hasEncTables) {
    compressed = encodeCompressedBlock(src, 0, actualLen, llTable, ofTable, mlTable);
  }
  if (compressed != null) {
    writeBlockHeader(out, isLast, 2 as u32, compressed.len);
    out.writeBytes(compressed.data, compressed.len);
  } else {
    writeBlockHeader(out, isLast, 0 as u32, actualLen);
    out.writeBytes(src, actualLen);
  }
  return out;
}

// ---------- RFC 8878 Compressed_Block tables & bit readers ----------

const ZSTD_HUF_MAX_BITS: i32 = 11;
const ZSTD_HUF_TABLE_SIZE: usize = 2048; // 1 << 11
const ZSTD_FSE_MAX_LOG: i32 = 9;
const ZSTD_FSE_MAX_TABLE_SIZE: usize = 512; // 1 << 9
const ZSTD_LL_MAX_SYM: i32 = 35;
const ZSTD_OF_MAX_SYM: i32 = 31;
const ZSTD_ML_MAX_SYM: i32 = 52;
const ZSTD_HUF_WEIGHT_MAX_SYM: i32 = 12;
const ZSTD_HUF_WEIGHT_MAX_LOG: i32 = 6;
const ZSTD_LL_MAX_LOG: i32 = 9;
const ZSTD_OF_MAX_LOG: i32 = 8;
const ZSTD_ML_MAX_LOG: i32 = 9;

// Returns index of highest set bit (0..31) for non-zero v.
function highestBit32(v: u32): i32 {
  let x = v;
  let r: i32 = 0;
  if ((x & (0xFFFF0000 as u32)) != (0 as u32)) { x = x >> (16 as u32); r += 16; }
  if ((x & (0xFF00 as u32)) != (0 as u32)) { x = x >> (8 as u32); r += 8; }
  if ((x & (0xF0 as u32)) != (0 as u32)) { x = x >> (4 as u32); r += 4; }
  if ((x & (0x0C as u32)) != (0 as u32)) { x = x >> (2 as u32); r += 2; }
  if ((x & (0x02 as u32)) != (0 as u32)) { r += 1; }
  return r;
}

// RFC 8878 §3.1.1.3.2.2.1 predefined Literal Length distribution (accuracyLog = 6, sum = 64).
function llDefaultNorm(idx: i32): i32 {
  switch (idx) {
    case 0: return 4;
    case 1: return 3;
    case 2: case 3: case 4: case 5: case 6: case 7: case 8: case 9: case 10: case 11: case 12: return 2;
    case 13: case 14: case 15: return 1;
    case 16: case 17: case 18: case 19: case 20: case 21: case 22: case 23: case 24: return 2;
    case 25: return 3;
    case 26: return 2;
    case 27: case 28: case 29: case 30: case 31: return 1;
    case 32: case 33: case 34: case 35: return -1;
    default: return 0;
  }
}

// RFC 8878 §3.1.1.3.2.2.2 predefined Match Length distribution (accuracyLog = 6, sum = 64).
function mlDefaultNorm(idx: i32): i32 {
  switch (idx) {
    case 0: return 1;
    case 1: return 4;
    case 2: return 3;
    case 3: case 4: case 5: case 6: case 7: case 8: return 2;
    case 46: case 47: case 48: case 49: case 50: case 51: case 52: return -1;
    default:
      if (idx >= 9 && idx <= 45) return 1;
      return 0;
  }
}

// RFC 8878 §3.1.1.3.2.2.3 predefined Offset distribution (accuracyLog = 5, sum = 32).
function ofDefaultNorm(idx: i32): i32 {
  switch (idx) {
    case 6: case 7: case 8: return 2;
    case 24: case 25: case 26: case 27: case 28: return -1;
    default:
      if (idx >= 0 && idx <= 23) return 1;
      return 0;
  }
}

// RFC 8878 Table 10: Literal Length baselines and extra bits.
function llBaseline(code: i32): u32 {
  if (code <= 15) return code as u32;
  switch (code) {
    case 16: return 16 as u32;
    case 17: return 18 as u32;
    case 18: return 20 as u32;
    case 19: return 22 as u32;
    case 20: return 24 as u32;
    case 21: return 28 as u32;
    case 22: return 32 as u32;
    case 23: return 40 as u32;
    case 24: return 48 as u32;
    case 25: return 64 as u32;
    case 26: return 128 as u32;
    case 27: return 256 as u32;
    case 28: return 512 as u32;
    case 29: return 1024 as u32;
    case 30: return 2048 as u32;
    case 31: return 4096 as u32;
    case 32: return 8192 as u32;
    case 33: return 16384 as u32;
    case 34: return 32768 as u32;
    case 35: return 65536 as u32;
    default: return 0 as u32;
  }
}

function llExtraBits(code: i32): i32 {
  if (code <= 15) return 0;
  switch (code) {
    case 16: case 17: case 18: case 19: return 1;
    case 20: case 21: return 2;
    case 22: case 23: return 3;
    case 24: return 4;
    default:
      if (code >= 25 && code <= 35) return code - 19;
      return 0;
  }
}

// RFC 8878 Table 11: Match Length baselines and extra bits.
function mlBaseline(code: i32): u32 {
  if (code <= 31) return (code + 3) as u32;
  switch (code) {
    case 32: return 35 as u32;
    case 33: return 37 as u32;
    case 34: return 39 as u32;
    case 35: return 41 as u32;
    case 36: return 43 as u32;
    case 37: return 47 as u32;
    case 38: return 51 as u32;
    case 39: return 59 as u32;
    case 40: return 67 as u32;
    case 41: return 83 as u32;
    case 42: return 99 as u32;
    case 43: return 131 as u32;
    case 44: return 259 as u32;
    case 45: return 515 as u32;
    case 46: return 1027 as u32;
    case 47: return 2051 as u32;
    case 48: return 4099 as u32;
    case 49: return 8195 as u32;
    case 50: return 16387 as u32;
    case 51: return 32771 as u32;
    case 52: return 65539 as u32;
    default: return 0 as u32;
  }
}

function mlExtraBits(code: i32): i32 {
  if (code <= 31) return 0;
  switch (code) {
    case 32: case 33: case 34: case 35: return 1;
    case 36: case 37: return 2;
    case 38: case 39: return 3;
    case 40: case 41: return 4;
    case 42: return 5;
    default:
      if (code >= 43 && code <= 52) return code - 36;
      return 0;
  }
}

// Forward LSB-first bit reader used for FSE NCount headers.
class FwdBitReader {
  data: u8*;
  bytePos: isize;
  end: isize;
  bitBuf: u64;
  bitsInBuf: i32;
  bitsConsumed: isize;
  totalBits: isize;

  constructor(data: u8*, start: isize, len: isize) {
    this.data = data;
    this.bytePos = start;
    this.end = start + len;
    this.bitBuf = 0 as u64;
    this.bitsInBuf = 0;
    this.bitsConsumed = 0;
    this.totalBits = len * 8;
  }

  fill(): void {
    while (this.bitsInBuf <= 56 && this.bytePos < this.end) {
      this.bitBuf = this.bitBuf | ((byteAt(this.data, this.bytePos) as u64) << (this.bitsInBuf as u64));
      this.bytePos += 1;
      this.bitsInBuf += 8;
    }
  }

  peekBits(n: i32): u32 {
    if (n <= 0) return 0 as u32;
    if (this.bitsInBuf < n && this.bytePos < this.end) {
      this.fill();
    }
    let mask: u64 = (0xFFFFFFFF as u64) if n >= 32 else (((1 as u64) << (n as u64)) - (1 as u64));
    return (this.bitBuf & mask) as u32;
  }

  skipBits(n: i32): void {
    if (n <= 0) return;
    if (this.bitsInBuf < n && this.bytePos < this.end) {
      this.fill();
    }
    this.bitBuf = this.bitBuf >> (n as u64);
    this.bitsInBuf -= n;
    this.bitsConsumed += n as isize;
  }

  readBits(n: i32): u32 {
    let v = this.peekBits(n);
    this.skipBits(n);
    return v;
  }

  bytesConsumed(): isize {
    return (this.bitsConsumed + 7) >> 3;
  }
}

// Reverse MSB-first bit reader (RFC 8878 §4.1.1 / §4.2.2) with sentinel 1-bit at end.
class RevBitReader {
  data: u8*;
  start: isize;
  bytePos: isize;
  bitBuf: u64;
  bitsInBuf: i32;
  overflow: bool;

  constructor() {
    this.data = 0 as u8*;
    this.start = 0;
    this.bytePos = 0;
    this.bitBuf = 0 as u64;
    this.bitsInBuf = 0;
    this.overflow = false;
  }

  init(data: u8*, start: isize, len: isize): void throws Error {
    if (len <= 0) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: empty reverse bitstream" as u8*);
    }
    let last = byteAt(data, start + len - 1) as u32;
    if (last == (0 as u32)) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: missing bitstream sentinel bit" as u8*);
    }
    let topBit = highestBit32(last);
    this.data = data;
    this.start = start;
    this.bytePos = start + len - 1;
    let mask: u64 = ((1 as u64) << (topBit as u64)) - (1 as u64);
    this.bitBuf = (last as u64) & mask;
    this.bitsInBuf = topBit;
    this.overflow = false;
  }

  fill(): void {
    while (this.bitsInBuf <= 56 && this.bytePos > this.start) {
      this.bytePos -= 1;
      this.bitBuf = (this.bitBuf << (8 as u64)) | (byteAt(this.data, this.bytePos) as u64);
      this.bitsInBuf += 8;
    }
  }

  peekBits(n: i32): u32 {
    if (n <= 0) return 0 as u32;
    if (this.bitsInBuf < n && this.bytePos > this.start) {
      this.fill();
    }
    let mask: u64 = (0xFFFFFFFF as u64) if n >= 32 else (((1 as u64) << (n as u64)) - (1 as u64));
    if (this.bitsInBuf >= n) {
      return ((this.bitBuf >> ((this.bitsInBuf - n) as u64)) & mask) as u32;
    }
    return ((this.bitBuf << ((n - this.bitsInBuf) as u64)) & mask) as u32;
  }

  readBits(n: i32): u32 {
    if (n <= 0) return 0 as u32;
    let v = this.peekBits(n);
    this.bitsInBuf -= n;
    if (this.bitsInBuf < 0) {
      this.overflow = true;
    }
    return v;
  }

  consume(n: i32): void {
    if (n <= 0) return;
    if (this.bitsInBuf < n && this.bytePos > this.start) {
      this.fill();
    }
    this.bitsInBuf -= n;
    if (this.bitsInBuf < 0) {
      this.overflow = true;
    }
  }

  isDone(): bool {
    return !this.overflow && this.bytePos == this.start && this.bitsInBuf == 0;
  }
}

class FseTable {
  tableLog: i32;
  valid: bool;
  symbol: u8*;
  numBits: u8*;
  baseline: u16*;

  constructor() {
    this.tableLog = 0;
    this.valid = false;
    unsafe {
      this.symbol = alloc(ZSTD_FSE_MAX_TABLE_SIZE) as u8*;
      this.numBits = alloc(ZSTD_FSE_MAX_TABLE_SIZE) as u8*;
      this.baseline = alloc(ZSTD_FSE_MAX_TABLE_SIZE * 2) as u16*;
    }
  }

  setRle(sym: u8): void {
    this.tableLog = 0;
    setByteAt(this.symbol, 0, sym);
    setByteAt(this.numBits, 0, 0u8);
    setU16At(this.baseline, 0, 0 as u16);
    this.valid = true;
  }

  build(norm: i16*, maxSym: i32, tableLog: i32) throws Error {
    if (tableLog < 1 || tableLog > ZSTD_FSE_MAX_LOG) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: invalid FSE accuracy log" as u8*);
    }
    let tableSize: i32 = 1 << tableLog;
    let tableMask: i32 = tableSize - 1;
    let highThreshold: i32 = tableSize - 1;
    let symNext: u16* = 0 as u16*;
    unsafe {
      symNext = alloc(((maxSym + 1) * 2) as usize) as u16*;
    }

    let total: i32 = 0;
    for (let s: i32 = 0; s <= maxSym; s += 1) {
      let c = i16At(norm, s) as i32;
      if (c == -1) {
        if (highThreshold < 0) {
          throw zstdErr(ErrorKind.InvalidInput, "zstd: FSE table overflow" as u8*);
        }
        setByteAt(this.symbol, highThreshold, s as u8);
        highThreshold -= 1;
        setU16At(symNext, s, 1 as u16);
        total += 1;
      } else if (c >= 0) {
        setU16At(symNext, s, c as u16);
        total += c;
      } else {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: invalid FSE normalized count" as u8*);
      }
    }
    if (total != tableSize) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: FSE probability sum mismatch" as u8*);
    }

    let step: i32 = (tableSize >> 1) + (tableSize >> 3) + 3;
    let pos: i32 = 0;
    for (let s: i32 = 0; s <= maxSym; s += 1) {
      let c = i16At(norm, s) as i32;
      for (let i: i32 = 0; i < c; i += 1) {
        setByteAt(this.symbol, pos, s as u8);
        pos = (pos + step) & tableMask;
        while (pos > highThreshold) {
          pos = (pos + step) & tableMask;
        }
      }
    }
    if (pos != 0) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: corrupted FSE table spread" as u8*);
    }

    for (let u: i32 = 0; u < tableSize; u += 1) {
      let s = byteAt(this.symbol, u) as i32;
      let nextState = u16At(symNext, s) as u32;
      setU16At(symNext, s, (nextState + (1 as u32)) as u16);
      let nb = tableLog - highestBit32(nextState);
      setByteAt(this.numBits, u, nb as u8);
      setU16At(this.baseline, u, ((nextState << (nb as u32)) - (tableSize as u32)) as u16);
    }

    this.tableLog = tableLog;
    this.valid = true;
  }
}

// Parses an FSE normalized count header from data[start..start+availLen], writes into norm[0..maxSym],
// fills outMeta[0] = tableLog and outMeta[1] = actualMaxSym, and returns bytes consumed.
function readFseNCount(
  data: u8*,
  start: isize,
  availLen: isize,
  maxSym: i32,
  maxLog: i32,
  norm: i16*,
  outMeta: i32*,
): isize throws Error {
  if (availLen <= 0) {
    throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated FSE header" as u8*);
  }
  zeroBytes(norm as usize, ((maxSym + 1) * 2) as usize);

  let fr = new FwdBitReader(data, start, availLen);
  let tableLog = (fr.readBits(4) as i32) + 5;
  if (fr.bitsConsumed > fr.totalBits) {
    throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated FSE accuracy log" as u8*);
  }
  if (tableLog > maxLog) {
    throw zstdErr(ErrorKind.InvalidInput, "zstd: FSE accuracy log exceeds maximum" as u8*);
  }

  let remaining: i32 = (1 << tableLog) + 1;
  let threshold: i32 = 1 << tableLog;
  let nbBits: i32 = tableLog + 1;
  let sym: i32 = 0;
  let prevIsZero = false;

  while (remaining > 1 && sym <= maxSym) {
    if (prevIsZero) {
      let zPos = sym;
      while (true) {
        let rep = fr.readBits(2) as i32;
        if (fr.bitsConsumed > fr.totalBits) {
          throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated FSE zero run" as u8*);
        }
        if (rep < 3) {
          zPos += rep;
          break;
        }
        zPos += 3;
        if (zPos > maxSym + 1) {
          throw zstdErr(ErrorKind.InvalidInput, "zstd: FSE zero run exceeds max symbol" as u8*);
        }
      }
      if (zPos > maxSym + 1) {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: FSE zero run exceeds max symbol" as u8*);
      }
      while (sym < zPos) {
        setI16At(norm, sym, 0 as i16);
        sym += 1;
      }
      if (sym > maxSym) {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: FSE table exceeds max symbol" as u8*);
      }
    }

    let maxVal = (2 * threshold - 1) - remaining;
    let count: i32 = 0;
    let low = fr.peekBits(nbBits - 1) as i32;
    if (low < maxVal) {
      count = low;
      fr.skipBits(nbBits - 1);
    } else {
      let full = fr.peekBits(nbBits) as i32;
      fr.skipBits(nbBits);
      if (full >= threshold) {
        full -= maxVal;
      }
      count = full;
    }
    if (fr.bitsConsumed > fr.totalBits) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated FSE count" as u8*);
    }

    count -= 1;
    let absCount = count if count >= 0 else -count;
    remaining -= absCount;
    if (remaining < 1) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: FSE probability sum exceeds table size" as u8*);
    }
    setI16At(norm, sym, count as i16);
    sym += 1;
    prevIsZero = count == 0;

    while (remaining < threshold && threshold > 1) {
      nbBits -= 1;
      threshold = threshold >> 1;
    }
  }

  if (remaining != 1) {
    throw zstdErr(ErrorKind.InvalidInput, "zstd: FSE probability distribution incomplete" as u8*);
  }

  setI32At(outMeta, 0, tableLog);
  setI32At(outMeta, 1, sym - 1);
  return fr.bytesConsumed();
}

// Persistent frame-level decoder state across blocks.
class ZstdDecoderState {
  rep0: u32;
  rep1: u32;
  rep2: u32;
  hufValid: bool;
  hufMaxBits: i32;
  hufSym: u8*;
  hufNbBits: u8*;
  llTable: FseTable;
  ofTable: FseTable;
  mlTable: FseTable;
  litBuf: u8*;
  normBuf: i16*;
  metaBuf: i32*;
  weightsBuf: u8*;
  rankCount: i32*;
  rankStart: i32*;
  wTable: FseTable;
  initialized: bool;

  constructor() {
    this.rep0 = 1 as u32;
    this.rep1 = 4 as u32;
    this.rep2 = 8 as u32;
    this.hufValid = false;
    this.hufMaxBits = 0;
    this.hufSym = 0 as u8*;
    this.hufNbBits = 0 as u8*;
    this.llTable = 0 as FseTable;
    this.ofTable = 0 as FseTable;
    this.mlTable = 0 as FseTable;
    this.litBuf = 0 as u8*;
    this.normBuf = 0 as i16*;
    this.metaBuf = 0 as i32*;
    this.weightsBuf = 0 as u8*;
    this.rankCount = 0 as i32*;
    this.rankStart = 0 as i32*;
    this.wTable = 0 as FseTable;
    this.initialized = false;
  }

  ensureInit(): void {
    if (this.initialized) return;
    unsafe {
      this.hufSym = alloc(ZSTD_HUF_TABLE_SIZE) as u8*;
      this.hufNbBits = alloc(ZSTD_HUF_TABLE_SIZE) as u8*;
      this.litBuf = alloc(ZSTD_BLOCK_MAX as usize) as u8*;
      this.normBuf = alloc(128) as i16*; // up to 64 i16 entries
      this.metaBuf = alloc(16) as i32*;
      this.weightsBuf = alloc(256) as u8*;
      this.rankCount = alloc(64) as i32*; // up to 16 i32 entries
      this.rankStart = alloc(64) as i32*;
    }
    this.llTable = new FseTable();
    this.ofTable = new FseTable();
    this.mlTable = new FseTable();
    this.wTable = new FseTable();
    this.initialized = true;
  }

  buildHuffmanFromWeights(numWeights: isize) throws Error {
    if (numWeights <= 0 || numWeights >= 256) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: invalid Huffman weight count" as u8*);
    }
    let weights = this.weightsBuf;
    let weightSum: u32 = 0 as u32;
    for (let i: isize = 0; i < numWeights; i += 1) {
      let w = byteAt(weights, i) as i32;
      if (w > ZSTD_HUF_MAX_BITS) {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: Huffman weight exceeds 11" as u8*);
      }
      if (w > 0) {
        weightSum += (1 as u32) << ((w - 1) as u32);
      }
    }
    if (weightSum == (0 as u32)) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: empty Huffman weight table" as u8*);
    }
    let maxNbBits = highestBit32(weightSum) + 1;
    if (maxNbBits < 1 || maxNbBits > ZSTD_HUF_MAX_BITS) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: Huffman max bits out of range" as u8*);
    }
    let tableSize: u32 = (1 as u32) << (maxNbBits as u32);
    let rem = tableSize - weightSum;
    if (rem == (0 as u32) || (rem & (rem - (1 as u32))) != (0 as u32)) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: invalid Huffman weight sum" as u8*);
    }
    let lastWeight = highestBit32(rem) + 1;
    if (lastWeight > ZSTD_HUF_MAX_BITS) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: deduced Huffman weight exceeds 11" as u8*);
    }
    setByteAt(weights, numWeights, lastWeight as u8);
    let totalSyms = numWeights + 1;

    zeroBytes(this.rankCount as usize, 64);
    for (let s: isize = 0; s < totalSyms; s += 1) {
      let w = byteAt(weights, s) as i32;
      if (w > 0) {
        setI32At(this.rankCount, w, i32At(this.rankCount, w) + 1);
      }
    }
    setI32At(this.rankStart, 1, 0);
    for (let w: i32 = 1; w <= maxNbBits; w += 1) {
      let span: i32 = 1 << (w - 1);
      setI32At(this.rankStart, w + 1, i32At(this.rankStart, w) + i32At(this.rankCount, w) * span);
    }
    if (i32At(this.rankStart, maxNbBits + 1) != (tableSize as i32)) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: corrupted Huffman table layout" as u8*);
    }

    for (let s: isize = 0; s < totalSyms; s += 1) {
      let w = byteAt(weights, s) as i32;
      if (w > 0) {
        let nb = (maxNbBits + 1 - w) as u8;
        let span: i32 = 1 << (w - 1);
        let idx = i32At(this.rankStart, w);
        unsafe {
          for (let k: i32 = 0; k < span; k += 1) {
            this.hufSym[idx + k] = s as u8;
            this.hufNbBits[idx + k] = nb;
          }
        }
        setI32At(this.rankStart, w, idx + span);
      }
    }

    this.hufMaxBits = maxNbBits;
    this.hufValid = true;
  }

  readHuffmanTree(src: u8*, start: isize, avail: isize) throws Error {
    if (avail <= 0) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated Huffman header" as u8*);
    }
    let hb = byteAt(src, start) as i32;
    if (hb >= 128) {
      // Direct 4-bit weights.
      let numWeights = (hb - 127) as isize;
      let numBytes = (numWeights + 1) >> 1;
      if (1 + numBytes > avail) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated direct Huffman weights" as u8*);
      }
      for (let i: isize = 0; i < numWeights; i += 1) {
        let b = byteAt(src, start + 1 + (i >> 1)) as i32;
        if ((i & 1) == 0) {
          setByteAt(this.weightsBuf, i, ((b >> 4) & 0x0F) as u8);
        } else {
          setByteAt(this.weightsBuf, i, (b & 0x0F) as u8);
        }
      }
      this.buildHuffmanFromWeights(numWeights);
      setI32At(this.metaBuf, 2, (1 + numBytes) as i32);
      return;
    }

    // FSE-compressed weights.
    let compSize = hb as isize;
    if (compSize < 2 || 1 + compSize > avail) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: invalid FSE Huffman weights size" as u8*);
    }
    let wStart = start + 1;
    let hdrBytes = readFseNCount(
      src,
      wStart,
      compSize,
      ZSTD_HUF_WEIGHT_MAX_SYM,
      ZSTD_HUF_WEIGHT_MAX_LOG,
      this.normBuf,
      this.metaBuf,
    );
    if (hdrBytes >= compSize) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: missing FSE Huffman weights stream" as u8*);
    }
    this.wTable.build(this.normBuf, i32At(this.metaBuf, 1), i32At(this.metaBuf, 0));

    let br = new RevBitReader();
    br.init(src, wStart + hdrBytes, compSize - hdrBytes);
    let wtLog = this.wTable.tableLog;
    let state1 = br.readBits(wtLog) as i32;
    let state2 = br.readBits(wtLog) as i32;
    if (br.overflow) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: truncated FSE Huffman weight states" as u8*);
    }

    let outLen: isize = 0;
    while (true) {
      if (outLen >= 255) {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: too many Huffman weights" as u8*);
      }
      setByteAt(this.weightsBuf, outLen, byteAt(this.wTable.symbol, state1));
      outLen += 1;
      let nb1 = byteAt(this.wTable.numBits, state1) as i32;
      let bits1 = br.readBits(nb1) as i32;
      state1 = (u16At(this.wTable.baseline, state1) as i32) + bits1;
      if (br.overflow) {
        if (outLen >= 255) {
          throw zstdErr(ErrorKind.InvalidInput, "zstd: too many Huffman weights" as u8*);
        }
        setByteAt(this.weightsBuf, outLen, byteAt(this.wTable.symbol, state2));
        outLen += 1;
        break;
      }

      if (outLen >= 255) {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: too many Huffman weights" as u8*);
      }
      setByteAt(this.weightsBuf, outLen, byteAt(this.wTable.symbol, state2));
      outLen += 1;
      let nb2 = byteAt(this.wTable.numBits, state2) as i32;
      let bits2 = br.readBits(nb2) as i32;
      state2 = (u16At(this.wTable.baseline, state2) as i32) + bits2;
      if (br.overflow) {
        if (outLen >= 255) {
          throw zstdErr(ErrorKind.InvalidInput, "zstd: too many Huffman weights" as u8*);
        }
        setByteAt(this.weightsBuf, outLen, byteAt(this.wTable.symbol, state1));
        outLen += 1;
        break;
      }
    }

    this.buildHuffmanFromWeights(outLen);
    setI32At(this.metaBuf, 2, (1 + compSize) as i32);
  }

  decodeHuffmanStream(src: u8*, start: isize, len: isize, dst: u8*, expectedLen: isize) throws Error {
    let br = new RevBitReader();
    br.init(src, start, len);
    let maxBits = this.hufMaxBits;
    for (let i: isize = 0; i < expectedLen; i += 1) {
      let idx = br.peekBits(maxBits) as isize;
      let nb = byteAt(this.hufNbBits, idx) as i32;
      if (nb <= 0) {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: invalid Huffman code" as u8*);
      }
      setByteAt(dst, i, byteAt(this.hufSym, idx));
      br.consume(nb);
      if (br.overflow) {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: Huffman stream overflow" as u8*);
      }
    }
    if (!br.isDone()) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: Huffman stream trailing bits" as u8*);
    }
  }

  loadSeqTable(
    tbl: FseTable,
    mode: u32,
    kind: i32, // 0=LL, 1=OF, 2=ML
    src: u8*,
    pos: isize,
    blockEnd: isize,
  ): isize throws Error {
    let maxSym: i32 = ZSTD_LL_MAX_SYM;
    let maxLog: i32 = ZSTD_LL_MAX_LOG;
    if (kind == 1) {
      maxSym = ZSTD_OF_MAX_SYM;
      maxLog = ZSTD_OF_MAX_LOG;
    } else if (kind == 2) {
      maxSym = ZSTD_ML_MAX_SYM;
      maxLog = ZSTD_ML_MAX_LOG;
    }

    if (mode == (0 as u32)) {
      // Predefined_Mode.
      if (kind == 0) {
        for (let i: i32 = 0; i <= 35; i += 1) setI16At(this.normBuf, i, llDefaultNorm(i) as i16);
        tbl.build(this.normBuf, 35, 6);
      } else if (kind == 1) {
        for (let i: i32 = 0; i <= 28; i += 1) setI16At(this.normBuf, i, ofDefaultNorm(i) as i16);
        tbl.build(this.normBuf, 28, 5);
      } else {
        for (let i: i32 = 0; i <= 52; i += 1) setI16At(this.normBuf, i, mlDefaultNorm(i) as i16);
        tbl.build(this.normBuf, 52, 6);
      }
      return pos;
    }

    if (mode == (1 as u32)) {
      // RLE_Mode.
      if (pos >= blockEnd) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated RLE sequence table" as u8*);
      }
      let sym = byteAt(src, pos);
      if ((sym as i32) > maxSym) {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: RLE sequence symbol out of range" as u8*);
      }
      tbl.setRle(sym);
      return pos + 1;
    }

    if (mode == (2 as u32)) {
      // FSE_Compressed_Mode.
      let consumed = readFseNCount(src, pos, blockEnd - pos, maxSym, maxLog, this.normBuf, this.metaBuf);
      tbl.build(this.normBuf, i32At(this.metaBuf, 1), i32At(this.metaBuf, 0));
      return pos + consumed;
    }

    // Repeat_Mode (3).
    if (!tbl.valid) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: repeat FSE table without prior table" as u8*);
    }
    return pos;
  }
}

function decodeCompressedBlock(
  state: ZstdDecoderState,
  src: u8*,
  blockStart: isize,
  blockSize: isize,
  out: ByteBuffer,
  maxOut: isize,
): void throws Error {
  if (blockSize < 2) {
    throw zstdErr(ErrorKind.InvalidInput, "zstd: compressed block too short" as u8*);
  }
  state.ensureInit();

  let pos = blockStart;
  let blockEnd = blockStart + blockSize;

  // --- 1. Literals Section (RFC 8878 §3.1.1.3.1) ---
  let lp = byteAt(src, pos) as u32;
  let litType = lp & (3 as u32);
  let sizeFmt = (lp >> (2 as u32)) & (3 as u32);
  let litPtr: u8* = state.litBuf;
  let regenSize: isize = 0;

  if (litType == (0 as u32) || litType == (1 as u32)) {
    let hdrSize: isize = 1;
    if (sizeFmt == (0 as u32) || sizeFmt == (2 as u32)) {
      regenSize = (lp >> (3 as u32)) as isize;
      hdrSize = 1;
    } else if (sizeFmt == (1 as u32)) {
      if (pos + 2 > blockEnd) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated literals header" as u8*);
      }
      regenSize = ((lp >> (4 as u32)) | ((byteAt(src, pos + 1) as u32) << (4 as u32))) as isize;
      hdrSize = 2;
    } else {
      if (pos + 3 > blockEnd) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated literals header" as u8*);
      }
      regenSize = ((lp >> (4 as u32)) |
        ((byteAt(src, pos + 1) as u32) << (4 as u32)) |
        ((byteAt(src, pos + 2) as u32) << (12 as u32))) as isize;
      hdrSize = 3;
    }
    pos += hdrSize;

    if (regenSize > ZSTD_BLOCK_MAX) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: literals size exceeds 128 KiB" as u8*);
    }
    if (regenSize > maxOut - out.len) {
      throw zstdErr(ErrorKind.OutOfBounds, "zstd: decompressed output exceeds limit" as u8*);
    }

    if (litType == (0 as u32)) {
      if (regenSize > blockEnd - pos) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated raw literals" as u8*);
      }
      litPtr = ptrAdd(src, pos);
      pos += regenSize;
    } else {
      if (pos >= blockEnd) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated RLE literal byte" as u8*);
      }
      let fill = byteAt(src, pos);
      pos += 1;
      if (regenSize > 0) {
        fillBytes(state.litBuf as usize, fill, regenSize as usize);
      }
      litPtr = state.litBuf;
    }
  } else {
    // Compressed (2) or Treeless (3) Huffman literals.
    let numStreams: i32 = 4;
    let hdrSize: isize = 3;
    let compSize: isize = 0;

    if (sizeFmt == (0 as u32) || sizeFmt == (1 as u32)) {
      if (pos + 3 > blockEnd) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated compressed literals header" as u8*);
      }
      let v = (lp >> (4 as u32)) |
        ((byteAt(src, pos + 1) as u32) << (4 as u32)) |
        ((byteAt(src, pos + 2) as u32) << (12 as u32));
      regenSize = (v & (0x3FF as u32)) as isize;
      compSize = ((v >> (10 as u32)) & (0x3FF as u32)) as isize;
      numStreams = 1 if sizeFmt == (0 as u32) else 4;
      hdrSize = 3;
    } else if (sizeFmt == (2 as u32)) {
      if (pos + 4 > blockEnd) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated compressed literals header" as u8*);
      }
      let v = (lp >> (4 as u32)) |
        ((byteAt(src, pos + 1) as u32) << (4 as u32)) |
        ((byteAt(src, pos + 2) as u32) << (12 as u32)) |
        ((byteAt(src, pos + 3) as u32) << (20 as u32));
      regenSize = (v & (0x3FFF as u32)) as isize;
      compSize = ((v >> (14 as u32)) & (0x3FFF as u32)) as isize;
      numStreams = 4;
      hdrSize = 4;
    } else {
      if (pos + 5 > blockEnd) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated compressed literals header" as u8*);
      }
      let v0 = readU32LE(src, pos) >> (4 as u32);
      regenSize = (v0 & (0x3FFFF as u32)) as isize;
      compSize = (((v0 >> (18 as u32)) & (0x3FF as u32)) | ((byteAt(src, pos + 4) as u32) << (10 as u32))) as isize;
      numStreams = 4;
      hdrSize = 5;
    }
    pos += hdrSize;

    if (regenSize > ZSTD_BLOCK_MAX) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: literals size exceeds 128 KiB" as u8*);
    }
    if (regenSize > maxOut - out.len) {
      throw zstdErr(ErrorKind.OutOfBounds, "zstd: decompressed output exceeds limit" as u8*);
    }
    if (compSize <= 0 || compSize > blockEnd - pos) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated compressed literals payload" as u8*);
    }

    let litEnd = pos + compSize;
    if (litType == (2 as u32)) {
      state.readHuffmanTree(src, pos, litEnd - pos);
      pos += i32At(state.metaBuf, 2) as isize;
    } else if (!state.hufValid) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: treeless literals without prior Huffman table" as u8*);
    }

    if (pos >= litEnd) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: missing Huffman literal stream" as u8*);
    }

    if (numStreams == 1) {
      state.decodeHuffmanStream(src, pos, litEnd - pos, state.litBuf, regenSize);
    } else {
      if (pos + 6 > litEnd) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated Huffman 4-stream jump table" as u8*);
      }
      let s1Len = readU16LE(src, pos) as isize;
      let s2Len = readU16LE(src, pos + 2) as isize;
      let s3Len = readU16LE(src, pos + 4) as isize;
      let sStart = pos + 6;
      let totalStreamBytes = litEnd - sStart;
      if (s1Len + s2Len + s3Len >= totalStreamBytes) {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: invalid Huffman 4-stream lengths" as u8*);
      }
      let s4Len = totalStreamBytes - (s1Len + s2Len + s3Len);
      let segLen = (regenSize + 3) >> 2;
      if (segLen * 3 > regenSize) {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: invalid Huffman 4-stream segment length" as u8*);
      }
      let s4OutLen = regenSize - segLen * 3;
      let p1 = sStart;
      let p2 = p1 + s1Len;
      let p3 = p2 + s2Len;
      let p4 = p3 + s3Len;
      state.decodeHuffmanStream(src, p1, s1Len, state.litBuf, segLen);
      state.decodeHuffmanStream(src, p2, s2Len, ptrAdd(state.litBuf, segLen), segLen);
      state.decodeHuffmanStream(src, p3, s3Len, ptrAdd(state.litBuf, segLen * 2), segLen);
      state.decodeHuffmanStream(src, p4, s4Len, ptrAdd(state.litBuf, segLen * 3), s4OutLen);
    }

    litPtr = state.litBuf;
    pos = litEnd;
  }

  // --- 2. Sequences Section (RFC 8878 §3.1.1.3.2) ---
  if (pos >= blockEnd) {
    throw zstdErr(ErrorKind.UnexpectedEof, "zstd: missing sequences header" as u8*);
  }
  let nb0 = byteAt(src, pos) as i32;
  pos += 1;
  let numSeq: i32 = 0;
  if (nb0 == 0) {
    numSeq = 0;
  } else if (nb0 < 128) {
    numSeq = nb0;
  } else if (nb0 < 255) {
    if (pos >= blockEnd) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated sequence count" as u8*);
    }
    numSeq = ((nb0 - 128) << 8) + (byteAt(src, pos) as i32);
    pos += 1;
  } else {
    if (pos + 2 > blockEnd) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated sequence count" as u8*);
    }
    numSeq = (byteAt(src, pos) as i32) + ((byteAt(src, pos + 1) as i32) << 8) + 0x7F00;
    pos += 2;
  }

  if (numSeq == 0) {
    if (pos != blockEnd) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: trailing bytes after zero sequences" as u8*);
    }
    if (regenSize > 0) {
      if (regenSize > maxOut - out.len) {
        throw zstdErr(ErrorKind.OutOfBounds, "zstd: decompressed output exceeds limit" as u8*);
      }
      out.writeBytes(litPtr, regenSize);
    }
    return;
  }

  if (pos >= blockEnd) {
    throw zstdErr(ErrorKind.UnexpectedEof, "zstd: missing sequence compression modes" as u8*);
  }
  let modes = byteAt(src, pos) as u32;
  pos += 1;
  if ((modes & (3 as u32)) != (0 as u32)) {
    throw zstdErr(ErrorKind.InvalidInput, "zstd: reserved sequence mode bits set" as u8*);
  }
  let llMode = (modes >> (6 as u32)) & (3 as u32);
  let ofMode = (modes >> (4 as u32)) & (3 as u32);
  let mlMode = (modes >> (2 as u32)) & (3 as u32);

  pos = state.loadSeqTable(state.llTable, llMode, 0, src, pos, blockEnd);
  pos = state.loadSeqTable(state.ofTable, ofMode, 1, src, pos, blockEnd);
  pos = state.loadSeqTable(state.mlTable, mlMode, 2, src, pos, blockEnd);

  let br = new RevBitReader();
  br.init(src, pos, blockEnd - pos);
  let llState = br.readBits(state.llTable.tableLog) as i32;
  let ofState = br.readBits(state.ofTable.tableLog) as i32;
  let mlState = br.readBits(state.mlTable.tableLog) as i32;
  if (br.overflow) {
    throw zstdErr(ErrorKind.InvalidInput, "zstd: truncated sequence FSE states" as u8*);
  }

  let litPos: isize = 0;
  let blockOutLen: isize = 0;

  for (let i: i32 = 0; i < numSeq; i += 1) {
    let llCode = byteAt(state.llTable.symbol, llState) as i32;
    let ofCode = byteAt(state.ofTable.symbol, ofState) as i32;
    let mlCode = byteAt(state.mlTable.symbol, mlState) as i32;
    if (llCode > ZSTD_LL_MAX_SYM || ofCode > ZSTD_OF_MAX_SYM || mlCode > ZSTD_ML_MAX_SYM) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: sequence code out of range" as u8*);
    }

    // RFC 8878 §3.1.1.3.2.2 extra bits order: Offset, Match Length, Literal Length.
    let ofVal: u32 = ((1 as u32) << (ofCode as u32)) + br.readBits(ofCode);
    let mlVal: u32 = mlBaseline(mlCode) + br.readBits(mlExtraBits(mlCode));
    let llVal: u32 = llBaseline(llCode) + br.readBits(llExtraBits(llCode));
    if (br.overflow) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: sequence bitstream overflow" as u8*);
    }

    // Update FSE states for next sequence (order: LL, ML, OF).
    if (i < numSeq - 1) {
      let llNb = byteAt(state.llTable.numBits, llState) as i32;
      llState = (u16At(state.llTable.baseline, llState) as i32) + (br.readBits(llNb) as i32);
      let mlNb = byteAt(state.mlTable.numBits, mlState) as i32;
      mlState = (u16At(state.mlTable.baseline, mlState) as i32) + (br.readBits(mlNb) as i32);
      let ofNb = byteAt(state.ofTable.numBits, ofState) as i32;
      ofState = (u16At(state.ofTable.baseline, ofState) as i32) + (br.readBits(ofNb) as i32);
      if (br.overflow) {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: sequence state update overflow" as u8*);
      }
    }

    // Resolve repeat offsets (RFC 8878 §3.1.1.5).
    let offset: u32 = 0 as u32;
    if (ofVal > (3 as u32)) {
      offset = ofVal - (3 as u32);
      state.rep2 = state.rep1;
      state.rep1 = state.rep0;
      state.rep0 = offset;
    } else {
      let repIdx: i32 = (ofVal - (1 as u32)) as i32;
      if (llVal == (0 as u32)) {
        repIdx += 1;
      }
      if (repIdx == 0) {
        offset = state.rep0;
      } else if (repIdx == 1) {
        offset = state.rep1;
        state.rep1 = state.rep0;
        state.rep0 = offset;
      } else if (repIdx == 2) {
        offset = state.rep2;
        state.rep2 = state.rep1;
        state.rep1 = state.rep0;
        state.rep0 = offset;
      } else {
        if (state.rep0 <= (1 as u32)) {
          throw zstdErr(ErrorKind.InvalidInput, "zstd: invalid repeat offset" as u8*);
        }
        offset = state.rep0 - (1 as u32);
        state.rep2 = state.rep1;
        state.rep1 = state.rep0;
        state.rep0 = offset;
      }
    }

    let ll = llVal as isize;
    let ml = mlVal as isize;
    if (ll > regenSize - litPos) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: literal length exceeds literals section" as u8*);
    }
    if (ll > ZSTD_BLOCK_MAX - blockOutLen) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: compressed block output exceeds 128 KiB" as u8*);
    }
    if (ll > maxOut - out.len) {
      throw zstdErr(ErrorKind.OutOfBounds, "zstd: decompressed output exceeds limit" as u8*);
    }
    if (ll > 0) {
      out.writeBytes(ptrAdd(litPtr, litPos), ll);
      litPos += ll;
      blockOutLen += ll;
    }

    let off = offset as isize;
    if (off <= 0 || off > out.len) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: match offset exceeds output history" as u8*);
    }
    if (ml > ZSTD_BLOCK_MAX - blockOutLen) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: compressed block output exceeds 128 KiB" as u8*);
    }
    if (ml > maxOut - out.len) {
      throw zstdErr(ErrorKind.OutOfBounds, "zstd: decompressed output exceeds limit" as u8*);
    }
    if (ml > 0) {
      out.ensure(ml);
      let d = out.data;
      let dstPos = out.len;
      let srcPos = dstPos - off;
      unsafe {
        for (let k: isize = 0; k < ml; k += 1) {
          d[dstPos + k] = d[srcPos + k];
        }
      }
      out.len += ml;
      blockOutLen += ml;
    }
  }

  if (!br.isDone()) {
    throw zstdErr(ErrorKind.InvalidInput, "zstd: sequence bitstream trailing bits" as u8*);
  }

  // Copy remaining literals after final sequence.
  let tailLit = regenSize - litPos;
  if (tailLit > 0) {
    if (tailLit > ZSTD_BLOCK_MAX - blockOutLen) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: compressed block output exceeds 128 KiB" as u8*);
    }
    if (tailLit > maxOut - out.len) {
      throw zstdErr(ErrorKind.OutOfBounds, "zstd: decompressed output exceeds limit" as u8*);
    }
    out.writeBytes(ptrAdd(litPtr, litPos), tailLit);
  }
}

// Decodes an RFC 8878 Zstandard frame with Raw, RLE & Compressed blocks, content checksum
// verification, and an explicit maximum decompressed output size.
export function zstdDecompressWithLimit(src: u8*, srcLen: isize, maxOut: isize): ByteBuffer throws Error {
  if (srcLen < 0) throw zstdErr(ErrorKind.InvalidInput, "zstd: negative input length" as u8*);
  if (maxOut < 0) throw zstdErr(ErrorKind.InvalidInput, "zstd: negative output limit" as u8*);
  if ((src as usize) == 0 || srcLen < 8) {
    throw zstdErr(ErrorKind.UnexpectedEof, "zstd: frame too short" as u8*);
  }

  let magic = readU32LE(src, 0);
  if (magic != ZSTD_FRAME_MAGIC) {
    throw zstdErr(ErrorKind.InvalidInput, "zstd: invalid frame magic" as u8*);
  }

  let pos: isize = 4;
  let fhd = byteAt(src, pos) as u32;
  pos += 1;

  if ((fhd & (0x08 as u32)) != (0 as u32)) {
    throw zstdErr(ErrorKind.InvalidInput, "zstd: reserved frame header bit set" as u8*);
  }
  let fcsFlag = (fhd >> (6 as u32)) & (3 as u32);
  let singleSegment = (fhd & (0x20 as u32)) != (0 as u32);
  let hasChecksum = (fhd & (0x04 as u32)) != (0 as u32);
  let dictIdFlag = fhd & (3 as u32);

  if (!singleSegment) {
    if (pos >= srcLen) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: missing window descriptor" as u8*);
    }
    pos += 1;
  }

  let dictIdSize: isize = 0;
  if (dictIdFlag == (1 as u32)) dictIdSize = 1;
  else if (dictIdFlag == (2 as u32)) dictIdSize = 2;
  else if (dictIdFlag == (3 as u32)) dictIdSize = 4;
  if (dictIdSize > 0) {
    if (pos + dictIdSize > srcLen) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated dictionary ID" as u8*);
    }
    throw zstdErr(ErrorKind.InvalidInput, "zstd: dictionary not supported" as u8*);
  }

  let hasContentSize = false;
  let contentSize: u64 = 0 as u64;
  if (fcsFlag == (0 as u32)) {
    if (singleSegment) {
      if (pos + 1 > srcLen) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated 1-byte content size" as u8*);
      }
      contentSize = byteAt(src, pos) as u64;
      pos += 1;
      hasContentSize = true;
    }
  } else if (fcsFlag == (1 as u32)) {
    if (pos + 2 > srcLen) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated 2-byte content size" as u8*);
    }
    contentSize = (readU16LE(src, pos) as u64) + (256 as u64);
    pos += 2;
    hasContentSize = true;
  } else if (fcsFlag == (2 as u32)) {
    if (pos + 4 > srcLen) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated 4-byte content size" as u8*);
    }
    contentSize = readU32LE(src, pos) as u64;
    pos += 4;
    hasContentSize = true;
  } else {
    if (pos + 8 > srcLen) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated 8-byte content size" as u8*);
    }
    contentSize = readU64LE(src, pos);
    pos += 8;
    hasContentSize = true;
  }

  if (hasContentSize && contentSize > (maxOut as u64)) {
    throw zstdErr(ErrorKind.OutOfBounds, "zstd: declared content size exceeds limit" as u8*);
  }

  let initCap: isize = 64;
  if (hasContentSize && contentSize > (0 as u64)) {
    let cs = contentSize as isize;
    if (cs > initCap) initCap = cs;
  }
  let out = new ByteBuffer(initCap);
  let state = new ZstdDecoderState();

  while (true) {
    if (pos + 3 > srcLen) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated block header" as u8*);
    }
    let bh = readU24LE(src, pos);
    pos += 3;

    let lastBlock = (bh & (1 as u32)) != (0 as u32);
    let blockType = (bh >> (1 as u32)) & (3 as u32);
    let blockSize = (bh >> (3 as u32)) as isize;

    if (blockSize > ZSTD_BLOCK_MAX) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: block size exceeds 128 KiB" as u8*);
    }

    if (blockType == (0 as u32)) {
      // Raw block.
      if (blockSize > srcLen - pos) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated raw block" as u8*);
      }
      if (blockSize > maxOut - out.len) {
        throw zstdErr(ErrorKind.OutOfBounds, "zstd: decompressed output exceeds limit" as u8*);
      }
      if (blockSize > 0) {
        out.writeBytes(ptrAdd(src, pos), blockSize);
        pos += blockSize;
      }
    } else if (blockType == (1 as u32)) {
      // RLE block: 1 byte repeated `blockSize` times.
      if (pos >= srcLen) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated RLE block" as u8*);
      }
      if (blockSize > maxOut - out.len) {
        throw zstdErr(ErrorKind.OutOfBounds, "zstd: decompressed output exceeds limit" as u8*);
      }
      let fill = byteAt(src, pos);
      pos += 1;
      if (blockSize > 0) {
        out.ensure(blockSize);
        fillBytes((out.data as usize) + (out.len as usize), fill, blockSize as usize);
        out.len += blockSize;
      }
    } else if (blockType == (2 as u32)) {
      // Compressed block (RFC 8878 §3.1.1.3).
      if (blockSize > srcLen - pos) {
        throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated compressed block" as u8*);
      }
      decodeCompressedBlock(state, src, pos, blockSize, out, maxOut);
      pos += blockSize;
    } else {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: reserved block type" as u8*);
    }

    if (lastBlock) break;
  }

  if (hasChecksum) {
    if (pos + 4 > srcLen) {
      throw zstdErr(ErrorKind.UnexpectedEof, "zstd: truncated content checksum" as u8*);
    }
    let expected = readU32LE(src, pos);
    let actual = zstdContentChecksum(out.data, out.len);
    if (actual != expected) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: content checksum mismatch" as u8*);
    }
    pos += 4;
  }

  if (hasContentSize && (out.len as u64) != contentSize) {
    throw zstdErr(ErrorKind.InvalidInput, "zstd: content size mismatch" as u8*);
  }

  return out;
}

// Decodes an RFC 8878 Zstandard frame with the default output size limit.
export function zstdDecompress(src: u8*, srcLen: isize): ByteBuffer throws Error {
  return zstdDecompressWithLimit(src, srcLen, DEFAULT_MAX_INFLATE_BYTES);
}

// Pull-streaming RFC 8878 Zstandard frame decoder reading one block at a time from `InputStream`.
export class StreamZstdState {
  private input: InputStream;
  private state: ZstdDecoderState;
  private window: ByteBuffer;
  private readPos: isize;
  private maxOut: isize;
  private hasContentSize: bool;
  private contentSize: u64;
  private hasChecksum: bool;
  private headerParsed: bool;
  private done: bool;

  constructor(input: InputStream, maxOut: isize = DEFAULT_MAX_INFLATE_BYTES) {
    this.input = input;
    this.state = new ZstdDecoderState();
    this.window = new ByteBuffer(4096);
    this.readPos = 0;
    this.maxOut = maxOut;
    this.hasContentSize = false;
    this.contentSize = 0 as u64;
    this.hasChecksum = false;
    this.headerParsed = false;
    this.done = false;
  }

  private readExactFromInput(dst: u8*, count: isize, errMsg: u8*): void throws Error {
    let got: isize = 0;
    while (got < count) {
      let n = this.input.read(ptrAdd(dst, got), (count - got) as usize);
      if (n <= 0) {
        throw zstdErr(ErrorKind.UnexpectedEof, errMsg);
      }
      got += n as isize;
    }
  }

  private parseHeader(): void throws Error {
    if (this.headerParsed) return;
    if (this.maxOut < 0) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: negative output limit" as u8*);
    }
    let hdr5: u8* = 0 as u8*;
    unsafe { hdr5 = alloc(5) as u8*; }
    this.readExactFromInput(hdr5, 5, "zstd: frame too short" as u8*);

    let magic = readU32LE(hdr5, 0);
    if (magic != ZSTD_FRAME_MAGIC) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: invalid frame magic" as u8*);
    }

    let fhd = byteAt(hdr5, 4) as u32;
    if ((fhd & (0x08 as u32)) != (0 as u32)) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: reserved frame header bit set" as u8*);
    }
    let fcsFlag = (fhd >> (6 as u32)) & (3 as u32);
    let singleSegment = (fhd & (0x20 as u32)) != (0 as u32);
    this.hasChecksum = (fhd & (0x04 as u32)) != (0 as u32);
    let dictIdFlag = fhd & (3 as u32);

    let tmp: u8* = 0 as u8*;
    unsafe { tmp = alloc(8) as u8*; }

    if (!singleSegment) {
      this.readExactFromInput(tmp, 1, "zstd: missing window descriptor" as u8*);
    }

    let dictIdSize: isize = 0;
    if (dictIdFlag == (1 as u32)) dictIdSize = 1;
    else if (dictIdFlag == (2 as u32)) dictIdSize = 2;
    else if (dictIdFlag == (3 as u32)) dictIdSize = 4;
    if (dictIdSize > 0) {
      this.readExactFromInput(tmp, dictIdSize, "zstd: truncated dictionary ID" as u8*);
      throw zstdErr(ErrorKind.InvalidInput, "zstd: dictionary not supported" as u8*);
    }

    this.hasContentSize = false;
    this.contentSize = 0 as u64;
    if (fcsFlag == (0 as u32)) {
      if (singleSegment) {
        this.readExactFromInput(tmp, 1, "zstd: truncated 1-byte content size" as u8*);
        this.contentSize = byteAt(tmp, 0) as u64;
        this.hasContentSize = true;
      }
    } else if (fcsFlag == (1 as u32)) {
      this.readExactFromInput(tmp, 2, "zstd: truncated 2-byte content size" as u8*);
      this.contentSize = (readU16LE(tmp, 0) as u64) + (256 as u64);
      this.hasContentSize = true;
    } else if (fcsFlag == (2 as u32)) {
      this.readExactFromInput(tmp, 4, "zstd: truncated 4-byte content size" as u8*);
      this.contentSize = readU32LE(tmp, 0) as u64;
      this.hasContentSize = true;
    } else {
      this.readExactFromInput(tmp, 8, "zstd: truncated 8-byte content size" as u8*);
      this.contentSize = readU64LE(tmp, 0);
      this.hasContentSize = true;
    }

    if (this.hasContentSize && this.contentSize > (this.maxOut as u64)) {
      throw zstdErr(ErrorKind.OutOfBounds, "zstd: declared content size exceeds limit" as u8*);
    }
    this.headerParsed = true;
  }

  private stepBlock(): bool throws Error {
    if (this.done) return false;
    this.parseHeader();

    let bhBuf: u8* = 0 as u8*;
    unsafe { bhBuf = alloc(3) as u8*; }
    this.readExactFromInput(bhBuf, 3, "zstd: truncated block header" as u8*);
    let bh = readU24LE(bhBuf, 0);

    let lastBlock = (bh & (1 as u32)) != (0 as u32);
    let blockType = (bh >> (1 as u32)) & (3 as u32);
    let blockSize = (bh >> (3 as u32)) as isize;
    if (blockSize > ZSTD_BLOCK_MAX) {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: block size exceeds 128 KiB" as u8*);
    }

    if (blockType == (0 as u32)) {
      if (blockSize > this.maxOut - this.window.len) {
        throw zstdErr(ErrorKind.OutOfBounds, "zstd: decompressed output exceeds limit" as u8*);
      }
      if (blockSize > 0) {
        let rawBuf: u8* = 0 as u8*;
        unsafe { rawBuf = alloc(blockSize as usize) as u8*; }
        this.readExactFromInput(rawBuf, blockSize, "zstd: truncated raw block" as u8*);
        this.window.writeBytes(rawBuf, blockSize);
      }
    } else if (blockType == (1 as u32)) {
      if (blockSize > this.maxOut - this.window.len) {
        throw zstdErr(ErrorKind.OutOfBounds, "zstd: decompressed output exceeds limit" as u8*);
      }
      let fillBuf: u8* = 0 as u8*;
      unsafe { fillBuf = alloc(1) as u8*; }
      this.readExactFromInput(fillBuf, 1, "zstd: truncated RLE block" as u8*);
      if (blockSize > 0) {
        this.window.ensure(blockSize);
        fillBytes((this.window.data as usize) + (this.window.len as usize), byteAt(fillBuf, 0), blockSize as usize);
        this.window.len += blockSize;
      }
    } else if (blockType == (2 as u32)) {
      let blkBuf: u8* = 0 as u8*;
      unsafe { blkBuf = alloc(blockSize as usize) as u8*; }
      this.readExactFromInput(blkBuf, blockSize, "zstd: truncated compressed block" as u8*);
      decodeCompressedBlock(this.state, blkBuf, 0, blockSize, this.window, this.maxOut);
    } else {
      throw zstdErr(ErrorKind.InvalidInput, "zstd: reserved block type" as u8*);
    }

    if (lastBlock) {
      if (this.hasChecksum) {
        let ckBuf: u8* = 0 as u8*;
        unsafe { ckBuf = alloc(4) as u8*; }
        this.readExactFromInput(ckBuf, 4, "zstd: truncated content checksum" as u8*);
        let expected = readU32LE(ckBuf, 0);
        let actual = zstdContentChecksum(this.window.data, this.window.len);
        if (actual != expected) {
          throw zstdErr(ErrorKind.InvalidInput, "zstd: content checksum mismatch" as u8*);
        }
      }
      if (this.hasContentSize && (this.window.len as u64) != this.contentSize) {
        throw zstdErr(ErrorKind.InvalidInput, "zstd: content size mismatch" as u8*);
      }
      this.done = true;
    }
    return true;
  }

  read(out: u8*, len: usize): i32 throws Error {
    if (len == 0 || (out as usize) == 0) return 0;
    while (this.readPos >= this.window.len && !this.done) {
      let _stepped = this.stepBlock();
    }
    let avail = this.window.len - this.readPos;
    if (avail <= 0) return 0;
    let take = avail;
    if ((len as isize) < take) take = len as isize;
    copyBytes(out as usize, (this.window.data as usize) + (this.readPos as usize), take as usize);
    this.readPos += take;
    return take as i32;
  }
}

export class Zstd {
  static compress(src: u8*, srcLen: isize): ByteBuffer {
    return zstdCompress(src, srcLen);
  }

  static decompress(src: u8*, srcLen: isize): ByteBuffer throws Error {
    return zstdDecompressWithLimit(src, srcLen, DEFAULT_MAX_INFLATE_BYTES);
  }

  static decompressWithLimit(src: u8*, srcLen: isize, maxOut: isize): ByteBuffer throws Error {
    return zstdDecompressWithLimit(src, srcLen, maxOut);
  }
}
