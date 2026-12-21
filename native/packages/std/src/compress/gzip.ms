// SPDX-License-Identifier: AGPL-3.0-or-later
// RFC 1952 gzip compress / decompress (`@modelscript/std/compress/gzip`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { crc32 } from "./crc32";
import { DEFAULT_MAX_INFLATE_BYTES, deflateRaw, inflateRawWithLimit } from "./deflate";

function gzipErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function byteAt(data: u8*, pos: isize): u8 {
  unsafe {
    return data[pos];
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

function writeU32LE(buf: ByteBuffer, v: u32): void {
  buf.writeByte((v & (255 as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (16 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (24 as u32)) & (255 as u32)) as i32);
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
  out.writeBytes(deflated.data, deflated.len);
  writeU32LE(out, crc32(data, actualLen));
  writeU32LE(out, actualLen as u32);
  return out;
}

// RFC 1952 gzip decompression with header flag handling, output limit, and CRC32/ISIZE validation.
export function gzipDecompressWithLimit(data: u8*, len: isize, maxOutputBytes: isize): ByteBuffer throws Error {
  if ((data as usize) == 0 || len < 18) {
    throw gzipErr(ErrorKind.UnexpectedEof, "gzip: input too short" as u8*);
  }
  if (byteAt(data, 0) != 0x1Fu8 || byteAt(data, 1) != 0x8Bu8) {
    throw gzipErr(ErrorKind.InvalidInput, "gzip: invalid magic header" as u8*);
  }
  if (byteAt(data, 2) != 8u8) {
    throw gzipErr(ErrorKind.InvalidInput, "gzip: unsupported compression method" as u8*);
  }
  let flg = byteAt(data, 3) as i32;
  if ((flg & 0xE0) != 0) {
    throw gzipErr(ErrorKind.InvalidInput, "gzip: reserved header flag bits set" as u8*);
  }

  let payloadEnd = len - 8;
  let pos: isize = 10;

  // FEXTRA (0x04)
  if ((flg & 0x04) != 0) {
    if (pos + 2 > payloadEnd) {
      throw gzipErr(ErrorKind.UnexpectedEof, "gzip: truncated FEXTRA length" as u8*);
    }
    let xlen = readU16LE(data, pos) as isize;
    pos += 2;
    if (pos + xlen > payloadEnd) {
      throw gzipErr(ErrorKind.UnexpectedEof, "gzip: truncated FEXTRA data" as u8*);
    }
    pos += xlen;
  }

  // FNAME (0x08)
  if ((flg & 0x08) != 0) {
    while (pos < payloadEnd && byteAt(data, pos) != 0u8) pos += 1;
    if (pos >= payloadEnd) {
      throw gzipErr(ErrorKind.UnexpectedEof, "gzip: unterminated FNAME string" as u8*);
    }
    pos += 1;
  }

  // FCOMMENT (0x10)
  if ((flg & 0x10) != 0) {
    while (pos < payloadEnd && byteAt(data, pos) != 0u8) pos += 1;
    if (pos >= payloadEnd) {
      throw gzipErr(ErrorKind.UnexpectedEof, "gzip: unterminated FCOMMENT string" as u8*);
    }
    pos += 1;
  }

  // FHCRC (0x02)
  if ((flg & 0x02) != 0) {
    if (pos + 2 > payloadEnd) {
      throw gzipErr(ErrorKind.UnexpectedEof, "gzip: truncated FHCRC field" as u8*);
    }
    let expectedHcrc = readU16LE(data, pos);
    let actualHcrc = crc32(data, pos) & (0xFFFF as u32);
    if (actualHcrc != expectedHcrc) {
      throw gzipErr(ErrorKind.InvalidInput, "gzip: header CRC16 mismatch" as u8*);
    }
    pos += 2;
  }

  if (pos >= payloadEnd) {
    throw gzipErr(ErrorKind.UnexpectedEof, "gzip: missing deflate payload" as u8*);
  }

  let payloadPtr: u8* = 0 as u8*;
  unsafe {
    payloadPtr = ((data as usize) + (pos as usize)) as u8*;
  }
  let out = inflateRawWithLimit(payloadPtr, payloadEnd - pos, maxOutputBytes);

  let expectedCrc = readU32LE(data, payloadEnd);
  let expectedSize = readU32LE(data, payloadEnd + 4);
  let actualCrc = crc32(out.data, out.len);
  let actualSize = out.len as u32;

  if (actualCrc != expectedCrc) {
    throw gzipErr(ErrorKind.InvalidInput, "gzip: CRC32 mismatch" as u8*);
  }
  if (actualSize != expectedSize) {
    throw gzipErr(ErrorKind.InvalidInput, "gzip: ISIZE mismatch" as u8*);
  }

  return out;
}

export function gzipDecompress(data: u8*, len: isize): ByteBuffer throws Error {
  return gzipDecompressWithLimit(data, len, DEFAULT_MAX_INFLATE_BYTES);
}

export class Gzip {
  static compress(data: u8*, len: isize): ByteBuffer {
    return gzipCompress(data, len);
  }

  static decompress(data: u8*, len: isize): ByteBuffer throws Error {
    return gzipDecompressWithLimit(data, len, DEFAULT_MAX_INFLATE_BYTES);
  }

  static decompressWithLimit(data: u8*, len: isize, maxOutputBytes: isize): ByteBuffer throws Error {
    return gzipDecompressWithLimit(data, len, maxOutputBytes);
  }
}
