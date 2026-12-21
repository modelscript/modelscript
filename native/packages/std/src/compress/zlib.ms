// SPDX-License-Identifier: AGPL-3.0-or-later
// RFC 1950 zlib stream compress / decompress (`@modelscript/std/compress/zlib`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { adler32 } from "./adler32";
import { DEFAULT_MAX_INFLATE_BYTES, deflateRaw, inflateRawWithLimit } from "./deflate";

function zlibErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function byteAt(data: u8*, pos: isize): u8 {
  unsafe {
    return data[pos];
  }
}

function readU32BE(data: u8*, pos: isize): u32 {
  unsafe {
    return ((data[pos] as u32) << (24 as u32)) |
      ((data[pos + 1] as u32) << (16 as u32)) |
      ((data[pos + 2] as u32) << (8 as u32)) |
      (data[pos + 3] as u32);
  }
}

function writeU32BE(buf: ByteBuffer, v: u32): void {
  buf.writeByte(((v >> (24 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (16 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (255 as u32)) as i32);
  buf.writeByte((v & (255 as u32)) as i32);
}

// RFC 1950 zlib compression: 2-byte header (0x78 0x9C) + raw DEFLATE + big-endian Adler-32 trailer.
export function zlibCompress(data: u8*, len: isize): ByteBuffer {
  let actualLen: isize = len if len > 0 else 0;
  let deflated = deflateRaw(data, actualLen);
  let out = new ByteBuffer(2 + deflated.len + 4);
  // CMF = 0x78 (CM=8 DEFLATE, CINFO=7 => 32K window)
  // FLG = 0x9C (FLEVEL=2 default, FDICT=0, FCHECK so 0x789C % 31 == 0)
  out.writeByte(0x78);
  out.writeByte(0x9C);
  out.writeBytes(deflated.data, deflated.len);
  writeU32BE(out, adler32(data, actualLen));
  return out;
}

// RFC 1950 zlib decompression with header checksum, output limit, and Adler-32 validation.
export function zlibDecompressWithLimit(data: u8*, len: isize, maxOutputBytes: isize): ByteBuffer throws Error {
  if ((data as usize) == 0 || len < 7) {
    throw zlibErr(ErrorKind.UnexpectedEof, "zlib: input too short" as u8*);
  }
  let cmf = byteAt(data, 0) as u32;
  let flg = byteAt(data, 1) as u32;
  if ((((cmf << (8 as u32)) | flg) % (31 as u32)) != (0 as u32)) {
    throw zlibErr(ErrorKind.InvalidInput, "zlib: invalid header checksum" as u8*);
  }
  if ((cmf & (0x0f as u32)) != (8 as u32)) {
    throw zlibErr(ErrorKind.InvalidInput, "zlib: unsupported compression method" as u8*);
  }
  if ((cmf >> (4 as u32)) > (7 as u32)) {
    throw zlibErr(ErrorKind.InvalidInput, "zlib: invalid window size" as u8*);
  }
  if ((flg & (0x20 as u32)) != (0 as u32)) {
    throw zlibErr(ErrorKind.InvalidInput, "zlib: preset dictionary not supported" as u8*);
  }

  let payloadLen = len - 6;
  let payloadPtr: u8* = 0 as u8*;
  unsafe {
    payloadPtr = ((data as usize) + 2) as u8*;
  }
  let out = inflateRawWithLimit(payloadPtr, payloadLen, maxOutputBytes);

  let expectedAdler = readU32BE(data, len - 4);
  let actualAdler = adler32(out.data, out.len);
  if (actualAdler != expectedAdler) {
    throw zlibErr(ErrorKind.InvalidInput, "zlib: Adler-32 checksum mismatch" as u8*);
  }
  return out;
}

export function zlibDecompress(data: u8*, len: isize): ByteBuffer throws Error {
  return zlibDecompressWithLimit(data, len, DEFAULT_MAX_INFLATE_BYTES);
}

export class Zlib {
  static compress(data: u8*, len: isize): ByteBuffer {
    return zlibCompress(data, len);
  }

  static decompress(data: u8*, len: isize): ByteBuffer throws Error {
    return zlibDecompressWithLimit(data, len, DEFAULT_MAX_INFLATE_BYTES);
  }

  static decompressWithLimit(data: u8*, len: isize, maxOutputBytes: isize): ByteBuffer throws Error {
    return zlibDecompressWithLimit(data, len, maxOutputBytes);
  }
}
