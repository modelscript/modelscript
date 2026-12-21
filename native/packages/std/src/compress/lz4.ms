// SPDX-License-Identifier: AGPL-3.0-or-later
// LZ4 block & frame codec (LZ4 Frame Format v1.6.4) and XXHash-32 (`@modelscript/std/compress/lz4`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { DEFAULT_MAX_INFLATE_BYTES } from "./deflate";

const LZ4_FRAME_MAGIC: u32 = 0x184D2204 as u32;
const LZ4_MIN_MATCH: isize = 4;
const LZ4_MFLIMIT: isize = 12;
const LZ4_LAST_LITERALS: isize = 5;
const LZ4_MAX_OFFSET: isize = 65535;
const LZ4_HASH_SIZE: isize = 4096;
const LZ4_HASH_SHIFT: u32 = 20 as u32;
const LZ4_BLOCK_MAX_64K: isize = 65536;

const XXH32_PRIME1: u32 = 0x9E3779B1 as u32;
const XXH32_PRIME2: u32 = 0x85EBCA77 as u32;
const XXH32_PRIME3: u32 = 0xC2B2AE3D as u32;
const XXH32_PRIME4: u32 = 0x27D4EB2F as u32;
const XXH32_PRIME5: u32 = 0x165667B1 as u32;

function lz4Err(kind: i32, msg: u8*): Error {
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

function readU16LE(data: u8*, pos: isize): u32 {
  unsafe {
    return (data[pos] as u32) | ((data[pos + 1] as u32) << (8 as u32));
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

function writeU32LE(buf: ByteBuffer, v: u32): void {
  buf.writeByte((v & (255 as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (16 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (24 as u32)) & (255 as u32)) as i32);
}

function writeU64LE(buf: ByteBuffer, v: u64): void {
  writeU32LE(buf, (v & (0xFFFFFFFF as u64)) as u32);
  writeU32LE(buf, ((v >> (32 as u64)) & (0xFFFFFFFF as u64)) as u32);
}

function rotl32(x: u32, r: u32): u32 {
  return (x << r) | (x >> ((32 as u32) - r));
}

function xxh32Round(acc: u32, input: u32): u32 {
  return rotl32(acc + input * XXH32_PRIME2, 13 as u32) * XXH32_PRIME1;
}

// XXHash-32 digest per the xxHash specification.
export function xxHash32(data: u8*, len: isize, seed: u32): u32 {
  let actualLen: isize = len if (data as usize) != 0 && len > 0 else 0;
  let pos: isize = 0;
  let h: u32 = 0 as u32;

  if (actualLen >= 16) {
    let v1 = seed + XXH32_PRIME1 + XXH32_PRIME2;
    let v2 = seed + XXH32_PRIME2;
    let v3 = seed;
    let v4 = seed - XXH32_PRIME1;
    let limit = actualLen - 16;
    while (pos <= limit) {
      v1 = xxh32Round(v1, readU32LE(data, pos));
      v2 = xxh32Round(v2, readU32LE(data, pos + 4));
      v3 = xxh32Round(v3, readU32LE(data, pos + 8));
      v4 = xxh32Round(v4, readU32LE(data, pos + 12));
      pos += 16;
    }
    h = rotl32(v1, 1 as u32) +
      rotl32(v2, 7 as u32) +
      rotl32(v3, 12 as u32) +
      rotl32(v4, 18 as u32);
  } else {
    h = seed + XXH32_PRIME5;
  }

  h = h + (actualLen as u32);

  while (pos + 4 <= actualLen) {
    h = rotl32(h + readU32LE(data, pos) * XXH32_PRIME3, 17 as u32) * XXH32_PRIME4;
    pos += 4;
  }
  while (pos < actualLen) {
    h = rotl32(h + (byteAt(data, pos) as u32) * XXH32_PRIME5, 11 as u32) * XXH32_PRIME1;
    pos += 1;
  }

  h = h ^ (h >> (15 as u32));
  h = h * XXH32_PRIME2;
  h = h ^ (h >> (13 as u32));
  h = h * XXH32_PRIME3;
  h = h ^ (h >> (16 as u32));
  return h;
}

function lz4Hash4(v: u32): isize {
  return ((v * XXH32_PRIME1) >> LZ4_HASH_SHIFT) as isize;
}

function writeLengthExt(out: ByteBuffer, extra: isize): void {
  let rem = extra;
  while (rem >= 255) {
    out.writeByte(255);
    rem -= 255;
  }
  out.writeByte(rem as i32);
}

// Compresses a single raw LZ4 block and appends it to `out`.
export function lz4CompressBlock(src: u8*, srcLen: isize, out: ByteBuffer): void {
  if ((src as usize) == 0 || srcLen <= 0) return;

  if (srcLen < LZ4_MFLIMIT + 1) {
    let litTok: i32 = (srcLen if srcLen < 15 else 15) as i32;
    out.writeByte(litTok << 4);
    if (srcLen >= 15) {
      writeLengthExt(out, srcLen - 15);
    }
    out.writeBytes(src, srcLen);
    return;
  }

  let ht: i32* = 0 as i32*;
  unsafe {
    ht = alloc((LZ4_HASH_SIZE * 4) as usize) as i32*;
    for (let i: isize = 0; i < LZ4_HASH_SIZE; i += 1) {
      ht[i] = -1;
    }
  }

  let ip: isize = 0;
  let anchor: isize = 0;
  let mfLimit = srcLen - LZ4_MFLIMIT;
  let matchLimit = srcLen - LZ4_LAST_LITERALS;

  while (ip <= mfLimit) {
    let cur = readU32LE(src, ip);
    let h = lz4Hash4(cur);
    let ref: isize = 0;
    unsafe {
      ref = ht[h] as isize;
      ht[h] = ip as i32;
    }

    if (ref >= 0 && (ip - ref) <= LZ4_MAX_OFFSET && readU32LE(src, ref) == cur) {
      let matchLen: isize = LZ4_MIN_MATCH;
      while (ip + matchLen < matchLimit && byteAt(src, ref + matchLen) == byteAt(src, ip + matchLen)) {
        matchLen += 1;
      }

      let litLen = ip - anchor;
      let litCode: i32 = (litLen if litLen < 15 else 15) as i32;
      let mlExtra = matchLen - LZ4_MIN_MATCH;
      let mlCode: i32 = (mlExtra if mlExtra < 15 else 15) as i32;

      out.writeByte((litCode << 4) | mlCode);
      if (litLen >= 15) {
        writeLengthExt(out, litLen - 15);
      }
      if (litLen > 0) {
        out.writeBytes(ptrAdd(src, anchor), litLen);
      }

      let offset = (ip - ref) as u32;
      writeU16LE(out, offset);

      if (mlExtra >= 15) {
        writeLengthExt(out, mlExtra - 15);
      }

      ip += matchLen;
      anchor = ip;
      if (ip <= mfLimit) {
        let prev = ip - 2;
        if (prev >= 0) {
          let ph = lz4Hash4(readU32LE(src, prev));
          unsafe {
            ht[ph] = prev as i32;
          }
        }
      }
    } else {
      ip += 1;
    }
  }

  let tailLen = srcLen - anchor;
  if (tailLen > 0) {
    let tailCode: i32 = (tailLen if tailLen < 15 else 15) as i32;
    out.writeByte(tailCode << 4);
    if (tailLen >= 15) {
      writeLengthExt(out, tailLen - 15);
    }
    out.writeBytes(ptrAdd(src, anchor), tailLen);
  }
}

function lz4DecompressBlockInto(
  src: u8*,
  srcLen: isize,
  out: ByteBuffer,
  maxTotalOut: isize,
  minAllowedOffsetStart: isize,
): void throws Error {
  if (srcLen == 0) return;
  if ((src as usize) == 0) {
    throw lz4Err(ErrorKind.UnexpectedEof, "lz4: null block input" as u8*);
  }

  let ip: isize = 0;
  while (ip < srcLen) {
    let token = byteAt(src, ip) as i32;
    ip += 1;

    // Decode literal length.
    let litLen: isize = (token >> 4) & 0x0F;
    if (litLen == 15) {
      while (true) {
        if (ip >= srcLen) {
          throw lz4Err(ErrorKind.UnexpectedEof, "lz4: truncated literal length" as u8*);
        }
        let s = byteAt(src, ip) as isize;
        ip += 1;
        if (s > maxTotalOut - out.len - litLen) {
          throw lz4Err(ErrorKind.OutOfBounds, "lz4: decompressed output exceeds limit" as u8*);
        }
        litLen += s;
        if (s != 255) break;
      }
    }

    if (litLen > srcLen - ip) {
      throw lz4Err(ErrorKind.UnexpectedEof, "lz4: truncated literal payload" as u8*);
    }
    if (litLen > maxTotalOut - out.len) {
      throw lz4Err(ErrorKind.OutOfBounds, "lz4: decompressed output exceeds limit" as u8*);
    }
    if (litLen > 0) {
      out.writeBytes(ptrAdd(src, ip), litLen);
      ip += litLen;
    }

    // Last sequence stops right after literals.
    if (ip >= srcLen) break;

    if (ip + 2 > srcLen) {
      throw lz4Err(ErrorKind.UnexpectedEof, "lz4: truncated match offset" as u8*);
    }
    let offset = readU16LE(src, ip) as isize;
    ip += 2;
    let available = out.len - minAllowedOffsetStart;
    if (offset == 0 || offset > available) {
      throw lz4Err(ErrorKind.InvalidInput, "lz4: invalid match offset" as u8*);
    }

    // Decode match length.
    let matchLen: isize = (token & 0x0F) + LZ4_MIN_MATCH;
    if ((token & 0x0F) == 15) {
      while (true) {
        if (ip >= srcLen) {
          throw lz4Err(ErrorKind.UnexpectedEof, "lz4: truncated match length" as u8*);
        }
        let s = byteAt(src, ip) as isize;
        ip += 1;
        if (s > maxTotalOut - out.len - matchLen) {
          throw lz4Err(ErrorKind.OutOfBounds, "lz4: decompressed output exceeds limit" as u8*);
        }
        matchLen += s;
        if (s != 255) break;
      }
    }

    if (matchLen > maxTotalOut - out.len) {
      throw lz4Err(ErrorKind.OutOfBounds, "lz4: decompressed output exceeds limit" as u8*);
    }

    out.ensure(matchLen);
    let dst = out.len;
    let srcOff = dst - offset;
    unsafe {
      for (let k: isize = 0; k < matchLen; k += 1) {
        out.data[dst + k] = out.data[srcOff + k];
      }
    }
    out.len = dst + matchLen;
  }
}

// Decompresses a single raw LZ4 block with an explicit output byte cap.
export function lz4DecompressBlock(src: u8*, srcLen: isize, maxOut: isize): ByteBuffer throws Error {
  if (srcLen < 0) throw lz4Err(ErrorKind.InvalidInput, "lz4: negative input length" as u8*);
  if (maxOut < 0) throw lz4Err(ErrorKind.InvalidInput, "lz4: negative output limit" as u8*);
  let initCap: isize = srcLen * 2;
  if (initCap < 64) initCap = 64;
  if (initCap > maxOut && maxOut > 0) initCap = maxOut;
  let out = new ByteBuffer(initCap);
  lz4DecompressBlockInto(src, srcLen, out, maxOut, 0);
  return out;
}

function lz4BlockMaxSize(bd: u32): isize {
  let code = (bd >> (4 as u32)) & (7 as u32);
  if (code == (4 as u32)) return 65536;
  if (code == (5 as u32)) return 262144;
  if (code == (6 as u32)) return 1048576;
  if (code == (7 as u32)) return 4194304;
  return -1;
}

// Compresses bytes into an LZ4 Frame Format v1.6.4 frame with header checksum,
// 8-byte content size, independent 64 KiB blocks, and XXHash-32 content checksum.
export function lz4CompressFrame(src: u8*, srcLen: isize): ByteBuffer {
  let actualLen: isize = srcLen if (src as usize) != 0 && srcLen > 0 else 0;
  let estCap = actualLen + 32;
  if (estCap < 64) estCap = 64;
  let out = new ByteBuffer(estCap);

  // Magic number (0x184D2204 LE).
  writeU32LE(out, LZ4_FRAME_MAGIC);

  // Frame descriptor: FLG=0x6C (ver=01, B.Indep=1, B.Checksum=0, C.Size=1, C.Checksum=1, DictID=0),
  // BD=0x40 (Block MaxSize = 64 KiB), 8-byte Content Size, 1-byte Header Checksum.
  let descStart = out.len;
  out.writeByte(0x6C);
  out.writeByte(0x40);
  writeU64LE(out, actualLen as u64);
  let descLen = out.len - descStart;
  let hc = (xxHash32(ptrAdd(out.data, descStart), descLen, 0 as u32) >> (8 as u32)) & (0xFF as u32);
  out.writeByte(hc as i32);

  // Data blocks (64 KiB chunks).
  let scratch = new ByteBuffer(LZ4_BLOCK_MAX_64K + 256);
  let pos: isize = 0;
  while (pos < actualLen) {
    let chunkLen = actualLen - pos;
    if (chunkLen > LZ4_BLOCK_MAX_64K) chunkLen = LZ4_BLOCK_MAX_64K;
    let chunkPtr = ptrAdd(src, pos);

    scratch.clear();
    lz4CompressBlock(chunkPtr, chunkLen, scratch);

    if (scratch.len < chunkLen) {
      writeU32LE(out, scratch.len as u32);
      out.writeBytes(scratch.data, scratch.len);
    } else {
      writeU32LE(out, (chunkLen as u32) | (0x80000000 as u32));
      out.writeBytes(chunkPtr, chunkLen);
    }
    pos += chunkLen;
  }

  // EndMark (0x00000000).
  writeU32LE(out, 0 as u32);

  // Content checksum (XXHash-32 of original uncompressed data, seed 0).
  writeU32LE(out, xxHash32(src, actualLen, 0 as u32));
  return out;
}

// Decompresses an LZ4 Frame Format v1.6.4 frame with an explicit output limit.
export function lz4DecompressFrameWithLimit(src: u8*, srcLen: isize, maxOut: isize): ByteBuffer throws Error {
  if (srcLen < 0) throw lz4Err(ErrorKind.InvalidInput, "lz4: negative input length" as u8*);
  if (maxOut < 0) throw lz4Err(ErrorKind.InvalidInput, "lz4: negative output limit" as u8*);
  if ((src as usize) == 0 || srcLen < 7) {
    throw lz4Err(ErrorKind.UnexpectedEof, "lz4: frame too short" as u8*);
  }

  let magic = readU32LE(src, 0);
  if (magic != LZ4_FRAME_MAGIC) {
    throw lz4Err(ErrorKind.InvalidInput, "lz4: invalid frame magic" as u8*);
  }

  let descStart: isize = 4;
  let pos: isize = descStart;
  let flg = byteAt(src, pos) as u32;
  let bd = byteAt(src, pos + 1) as u32;
  pos += 2;

  let version = (flg >> (6 as u32)) & (3 as u32);
  if (version != (1 as u32)) {
    throw lz4Err(ErrorKind.InvalidInput, "lz4: unsupported frame version" as u8*);
  }
  if ((flg & (0x02 as u32)) != (0 as u32)) {
    throw lz4Err(ErrorKind.InvalidInput, "lz4: reserved FLG bit set" as u8*);
  }
  if ((bd & (0x8F as u32)) != (0 as u32)) {
    throw lz4Err(ErrorKind.InvalidInput, "lz4: reserved BD bit set" as u8*);
  }
  let blockMaxSize = lz4BlockMaxSize(bd);
  if (blockMaxSize <= 0) {
    throw lz4Err(ErrorKind.InvalidInput, "lz4: invalid block maximum size" as u8*);
  }

  let blockIndep = (flg & (0x20 as u32)) != (0 as u32);
  let hasBlockChecksum = (flg & (0x10 as u32)) != (0 as u32);
  let hasContentSize = (flg & (0x08 as u32)) != (0 as u32);
  let hasContentChecksum = (flg & (0x04 as u32)) != (0 as u32);
  let hasDictId = (flg & (0x01 as u32)) != (0 as u32);

  let contentSize: u64 = 0 as u64;
  if (hasContentSize) {
    if (pos + 8 > srcLen) {
      throw lz4Err(ErrorKind.UnexpectedEof, "lz4: truncated content size" as u8*);
    }
    contentSize = readU64LE(src, pos);
    pos += 8;
    if (contentSize > (maxOut as u64)) {
      throw lz4Err(ErrorKind.OutOfBounds, "lz4: declared content size exceeds limit" as u8*);
    }
  }

  if (hasDictId) {
    if (pos + 4 > srcLen) {
      throw lz4Err(ErrorKind.UnexpectedEof, "lz4: truncated dictionary ID" as u8*);
    }
    throw lz4Err(ErrorKind.InvalidInput, "lz4: dictionary ID not supported" as u8*);
  }

  if (pos >= srcLen) {
    throw lz4Err(ErrorKind.UnexpectedEof, "lz4: missing header checksum" as u8*);
  }
  let expectedHc = byteAt(src, pos) as u32;
  let actualHc = (xxHash32(ptrAdd(src, descStart), pos - descStart, 0 as u32) >> (8 as u32)) & (0xFF as u32);
  if (actualHc != expectedHc) {
    throw lz4Err(ErrorKind.InvalidInput, "lz4: header checksum mismatch" as u8*);
  }
  pos += 1;

  let initCap: isize = 64;
  if (hasContentSize && contentSize > (0 as u64)) {
    let cs = contentSize as isize;
    if (cs > initCap) initCap = cs;
  } else if (srcLen * 2 > initCap) {
    initCap = srcLen * 2;
    if (initCap > maxOut && maxOut > 0) initCap = maxOut;
  }
  let out = new ByteBuffer(initCap);

  while (true) {
    if (pos + 4 > srcLen) {
      throw lz4Err(ErrorKind.UnexpectedEof, "lz4: truncated block header" as u8*);
    }
    let rawSize = readU32LE(src, pos);
    pos += 4;
    if (rawSize == (0 as u32)) break;

    let isUncompressed = (rawSize & (0x80000000 as u32)) != (0 as u32);
    let blockSize = (rawSize & (0x7FFFFFFF as u32)) as isize;
    if (blockSize > srcLen - pos) {
      throw lz4Err(ErrorKind.UnexpectedEof, "lz4: truncated block data" as u8*);
    }
    let blockPtr = ptrAdd(src, pos);
    pos += blockSize;

    if (hasBlockChecksum) {
      if (pos + 4 > srcLen) {
        throw lz4Err(ErrorKind.UnexpectedEof, "lz4: truncated block checksum" as u8*);
      }
      let expectedBc = readU32LE(src, pos);
      let actualBc = xxHash32(blockPtr, blockSize, 0 as u32);
      if (actualBc != expectedBc) {
        throw lz4Err(ErrorKind.InvalidInput, "lz4: block checksum mismatch" as u8*);
      }
      pos += 4;
    }

    if (isUncompressed) {
      if (blockSize > blockMaxSize) {
        throw lz4Err(ErrorKind.InvalidInput, "lz4: uncompressed block exceeds max size" as u8*);
      }
      if (blockSize > maxOut - out.len) {
        throw lz4Err(ErrorKind.OutOfBounds, "lz4: decompressed output exceeds limit" as u8*);
      }
      out.writeBytes(blockPtr, blockSize);
    } else {
      let blockStart = out.len;
      let minOffStart: isize = blockStart if blockIndep else 0;
      let blockLimit = maxOut;
      if (blockMaxSize <= maxOut - blockStart) {
        blockLimit = blockStart + blockMaxSize;
      }
      lz4DecompressBlockInto(blockPtr, blockSize, out, blockLimit, minOffStart);
    }
  }

  if (hasContentChecksum) {
    if (pos + 4 > srcLen) {
      throw lz4Err(ErrorKind.UnexpectedEof, "lz4: truncated content checksum" as u8*);
    }
    let expectedCc = readU32LE(src, pos);
    let actualCc = xxHash32(out.data, out.len, 0 as u32);
    if (actualCc != expectedCc) {
      throw lz4Err(ErrorKind.InvalidInput, "lz4: content checksum mismatch" as u8*);
    }
    pos += 4;
  }

  if (hasContentSize && (out.len as u64) != contentSize) {
    throw lz4Err(ErrorKind.InvalidInput, "lz4: content size mismatch" as u8*);
  }

  return out;
}

// Decompresses an LZ4 Frame Format v1.6.4 frame with the default output limit.
export function lz4DecompressFrame(src: u8*, srcLen: isize): ByteBuffer throws Error {
  return lz4DecompressFrameWithLimit(src, srcLen, DEFAULT_MAX_INFLATE_BYTES);
}

export class Lz4 {
  static compress(src: u8*, srcLen: isize): ByteBuffer {
    return lz4CompressFrame(src, srcLen);
  }

  static decompress(src: u8*, srcLen: isize): ByteBuffer throws Error {
    return lz4DecompressFrameWithLimit(src, srcLen, DEFAULT_MAX_INFLATE_BYTES);
  }

  static decompressWithLimit(src: u8*, srcLen: isize, maxOut: isize): ByteBuffer throws Error {
    return lz4DecompressFrameWithLimit(src, srcLen, maxOut);
  }
}
