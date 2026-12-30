// SPDX-License-Identifier: AGPL-3.0-or-later
// Streaming DEFLATE / gzip / Zstandard encoder and decoder wrappers over `InputStream` / `OutputStream`
// (`@modelscript/std/compress/stream`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { Crc32 } from "./crc32";
import { DEFAULT_MAX_INFLATE_BYTES, StreamInflateState, deflateBlock } from "./deflate";
import { StreamZstdState, ZSTD_BLOCK_MAX, zstdEncodeBlock, zstdWriteStreamHeader } from "./zstd";

const STREAM_CHUNK_SIZE: usize = 4096;
const STREAM_WINDOW_BYTES: isize = 32768;

function writeU32LEStream(buf: ByteBuffer, v: u32): void {
  buf.writeByte((v & (255 as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (16 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (24 as u32)) & (255 as u32)) as i32);
}

function checkAlreadyFinished(finished: bool, msg: u8*): void throws Error {
  if (finished) {
    throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString(msg as usize));
  }
}

// Streaming raw RFC 1951 DEFLATE encoder writing non-final byte-aligned blocks incrementally
// every 32 KiB and emitting the final block on `finish()`.
export class DeflateEncoder implements OutputStream {
  private out: OutputStream;
  private buf: ByteBuffer;
  private finished: bool;

  constructor(out: OutputStream) {
    this.out = out;
    this.buf = new ByteBuffer(1024);
    this.finished = false;
  }

  private emitChunk(isFinal: bool): void throws Error {
    let compressed = deflateBlock(this.buf.data, this.buf.len, isFinal);
    if (compressed.len > 0) {
      this.out.writeView(compressed.toView());
    }
    this.buf.clear();
  }

  write(data: u8*, len: usize): i32 throws Error {
    checkAlreadyFinished(this.finished, "deflate: encoder already finished" as u8*);
    if ((data as usize) == 0 || len == 0) return 0;
    let total = len as isize;
    let off: isize = 0;
    while (off < total) {
      let room = STREAM_WINDOW_BYTES - this.buf.len;
      let take = total - off;
      if (take > room) take = room;
      unsafe {
        this.buf.writeBytes(((data as usize) + (off as usize)) as u8*, take);
      }
      off += take;
      if (this.buf.len >= STREAM_WINDOW_BYTES) {
        this.emitChunk(false);
      }
    }
    return len as i32;
  }

  flush(): void throws Error {
    this.out.flush();
  }

  finish(): void throws Error {
    if (this.finished) return;
    this.emitChunk(true);
    this.out.flush();
    this.finished = true;
  }
}

// Streaming raw RFC 1951 INFLATE decoder pulling compressed chunks lazily from an `InputStream`.
export class InflateDecoder implements InputStream {
  private state: StreamInflateState;

  constructor(input: InputStream, maxOutputBytes: isize = DEFAULT_MAX_INFLATE_BYTES) {
    this.state = new StreamInflateState(input, maxOutputBytes);
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    return this.state.read(buffer, len);
  }

  readAll(): ByteBuffer throws Error {
    let out = new ByteBuffer(STREAM_CHUNK_SIZE as isize);
    let tmp: u8* = 0 as u8*;
    unsafe {
      tmp = alloc(STREAM_CHUNK_SIZE) as u8*;
    }
    while (true) {
      let n = this.read(tmp, STREAM_CHUNK_SIZE);
      if (n <= 0) break;
      out.writeBytes(tmp, n as isize);
    }
    return out;
  }
}

// Streaming RFC 1952 gzip encoder emitting the 10-byte header on first flush,
// incremental 32 KiB DEFLATE blocks with running CRC-32 / ISIZE, and the trailer on `finish()`.
export class GzipEncoder implements OutputStream {
  private out: OutputStream;
  private buf: ByteBuffer;
  private crc: Crc32;
  private totalIn: u32;
  private headerWritten: bool;
  private finished: bool;

  constructor(out: OutputStream) {
    this.out = out;
    this.buf = new ByteBuffer(1024);
    this.crc = new Crc32();
    this.totalIn = 0 as u32;
    this.headerWritten = false;
    this.finished = false;
  }

  private ensureHeader(): void throws Error {
    if (this.headerWritten) return;
    let hdr = new ByteBuffer(10);
    hdr.writeByte(0x1F);
    hdr.writeByte(0x8B);
    hdr.writeByte(8);
    hdr.writeByte(0);
    writeU32LEStream(hdr, 0 as u32);
    hdr.writeByte(0);
    hdr.writeByte(0xFF);
    this.out.writeView(hdr.toView());
    this.headerWritten = true;
  }

  private emitChunk(isFinal: bool): void throws Error {
    this.ensureHeader();
    let compressed = deflateBlock(this.buf.data, this.buf.len, isFinal);
    if (compressed.len > 0) {
      this.out.writeView(compressed.toView());
    }
    this.buf.clear();
  }

  write(data: u8*, len: usize): i32 throws Error {
    checkAlreadyFinished(this.finished, "gzip: encoder already finished" as u8*);
    if ((data as usize) == 0 || len == 0) return 0;
    this.crc.update(data, len as isize);
    this.totalIn = this.totalIn + (len as u32);
    let total = len as isize;
    let off: isize = 0;
    while (off < total) {
      let room = STREAM_WINDOW_BYTES - this.buf.len;
      let take = total - off;
      if (take > room) take = room;
      unsafe {
        this.buf.writeBytes(((data as usize) + (off as usize)) as u8*, take);
      }
      off += take;
      if (this.buf.len >= STREAM_WINDOW_BYTES) {
        this.emitChunk(false);
      }
    }
    return len as i32;
  }

  flush(): void throws Error {
    this.out.flush();
  }

  finish(): void throws Error {
    if (this.finished) return;
    this.emitChunk(true);
    let trailer = new ByteBuffer(8);
    writeU32LEStream(trailer, this.crc.finish());
    writeU32LEStream(trailer, this.totalIn);
    this.out.writeView(trailer.toView());
    this.out.flush();
    this.finished = true;
  }
}

function readByteFromStream(input: InputStream): i32 throws Error {
  let b: u8* = 0 as u8*;
  unsafe {
    b = alloc(1) as u8*;
  }
  let n = input.read(b, 1);
  if (n <= 0) return -1;
  unsafe {
    return b[0] as i32;
  }
}

function readU32LEPtr(p: u8*, off: isize): u32 {
  unsafe {
    return (p[off] as u32) |
      ((p[off + 1] as u32) << (8 as u32)) |
      ((p[off + 2] as u32) << (16 as u32)) |
      ((p[off + 3] as u32) << (24 as u32));
  }
}

function throwGzipStreamErr(kind: i32, msg: u8*): void throws Error {
  throw Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

// Streaming RFC 1952 gzip decoder lazily parsing the header on first read, streaming DEFLATE
// blocks incrementally with running CRC-32 / ISIZE, and validating the 8-byte trailer at EOF.
export class GzipDecoder implements InputStream {
  private input: InputStream;
  private state: StreamInflateState;
  private crc: Crc32;
  private totalOut: u32;
  private headerParsed: bool;
  private trailerChecked: bool;

  constructor(input: InputStream, maxOutputBytes: isize = DEFAULT_MAX_INFLATE_BYTES) {
    this.input = input;
    this.state = new StreamInflateState(input, maxOutputBytes);
    this.crc = new Crc32();
    this.totalOut = 0 as u32;
    this.headerParsed = false;
    this.trailerChecked = false;
  }

  private parseHeader(): void throws Error {
    if (this.headerParsed) return;
    let hdr = new ByteBuffer(10);
    let tmp: u8* = 0 as u8*;
    unsafe {
      tmp = alloc(10) as u8*;
    }
    let got: isize = 0;
    while (got < 10) {
      let ptr: u8* = 0 as u8*;
      unsafe {
        ptr = ((tmp as usize) + (got as usize)) as u8*;
      }
      let n = this.input.read(ptr, (10 - got) as usize);
      if (n <= 0) {
        throwGzipStreamErr(ErrorKind.UnexpectedEof, "gzip: input too short" as u8*);
      }
      got += n as isize;
    }
    hdr.writeBytes(tmp, 10);
    unsafe {
      if (hdr.data[0] != 0x1Fu8 || hdr.data[1] != 0x8Bu8) {
        throwGzipStreamErr(ErrorKind.InvalidInput, "gzip: invalid magic header" as u8*);
      }
      if (hdr.data[2] != 8u8) {
        throwGzipStreamErr(ErrorKind.InvalidInput, "gzip: unsupported compression method" as u8*);
      }
    }
    let flg: i32 = 0;
    unsafe {
      flg = hdr.data[3] as i32;
    }
    if ((flg & 0xE0) != 0) {
      throwGzipStreamErr(ErrorKind.InvalidInput, "gzip: reserved header flag bits set" as u8*);
    }

    // FEXTRA (0x04)
    if ((flg & 0x04) != 0) {
      let lo = readByteFromStream(this.input);
      let hi = readByteFromStream(this.input);
      if (lo < 0 || hi < 0) {
        throwGzipStreamErr(ErrorKind.UnexpectedEof, "gzip: truncated FEXTRA length" as u8*);
      }
      hdr.writeByte(lo);
      hdr.writeByte(hi);
      let xlen = (lo | (hi << 8)) as isize;
      for (let i: isize = 0; i < xlen; i += 1) {
        let b = readByteFromStream(this.input);
        if (b < 0) {
          throwGzipStreamErr(ErrorKind.UnexpectedEof, "gzip: truncated FEXTRA data" as u8*);
        }
        hdr.writeByte(b);
      }
    }

    // FNAME (0x08)
    if ((flg & 0x08) != 0) {
      while (true) {
        let b = readByteFromStream(this.input);
        if (b < 0) {
          throwGzipStreamErr(ErrorKind.UnexpectedEof, "gzip: unterminated FNAME string" as u8*);
        }
        hdr.writeByte(b);
        if (b == 0) break;
      }
    }

    // FCOMMENT (0x10)
    if ((flg & 0x10) != 0) {
      while (true) {
        let b = readByteFromStream(this.input);
        if (b < 0) {
          throwGzipStreamErr(ErrorKind.UnexpectedEof, "gzip: unterminated FCOMMENT string" as u8*);
        }
        hdr.writeByte(b);
        if (b == 0) break;
      }
    }

    // FHCRC (0x02)
    if ((flg & 0x02) != 0) {
      let lo = readByteFromStream(this.input);
      let hi = readByteFromStream(this.input);
      if (lo < 0 || hi < 0) {
        throwGzipStreamErr(ErrorKind.UnexpectedEof, "gzip: truncated FHCRC field" as u8*);
      }
      let expectedHcrc = (lo | (hi << 8)) as u32;
      let hc = new Crc32();
      hc.update(hdr.data, hdr.len);
      let actualHcrc = hc.finish() & (0xFFFF as u32);
      if (actualHcrc != expectedHcrc) {
        throwGzipStreamErr(ErrorKind.InvalidInput, "gzip: header CRC16 mismatch" as u8*);
      }
    }

    this.headerParsed = true;
  }

  private verifyTrailer(): void throws Error {
    if (this.trailerChecked) return;
    let trailer: u8* = 0 as u8*;
    unsafe {
      trailer = alloc(8) as u8*;
    }
    if (!this.state.readTrailingBytes(trailer, 8)) {
      throwGzipStreamErr(ErrorKind.UnexpectedEof, "gzip: truncated trailer" as u8*);
    }
    let expectedCrc = readU32LEPtr(trailer, 0);
    let expectedSize = readU32LEPtr(trailer, 4);
    let actualCrc = this.crc.finish();
    if (actualCrc != expectedCrc) {
      throwGzipStreamErr(ErrorKind.InvalidInput, "gzip: CRC32 mismatch" as u8*);
    }
    if (this.totalOut != expectedSize) {
      throwGzipStreamErr(ErrorKind.InvalidInput, "gzip: ISIZE mismatch" as u8*);
    }
    this.trailerChecked = true;
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    if (this.trailerChecked) return 0;
    this.parseHeader();
    let n = this.state.read(buffer, len);
    if (n > 0) {
      this.crc.update(buffer, n as isize);
      this.totalOut = this.totalOut + (n as u32);
      return n;
    }
    if (this.state.isDone()) {
      this.verifyTrailer();
    }
    return 0;
  }

  readAll(): ByteBuffer throws Error {
    let out = new ByteBuffer(STREAM_CHUNK_SIZE as isize);
    let tmp: u8* = 0 as u8*;
    unsafe {
      tmp = alloc(STREAM_CHUNK_SIZE) as u8*;
    }
    while (true) {
      let n = this.read(tmp, STREAM_CHUNK_SIZE);
      if (n <= 0) break;
      out.writeBytes(tmp, n as isize);
    }
    return out;
  }
}

// Streaming RFC 8878 Zstandard encoder emitting incremental 128 KiB compressed blocks
// and writing the final block on `finish()`.
export class ZstdEncoder implements OutputStream {
  private out: OutputStream;
  private buf: ByteBuffer;
  private headerWritten: bool;
  private finished: bool;

  constructor(out: OutputStream) {
    this.out = out;
    this.buf = new ByteBuffer(1024);
    this.headerWritten = false;
    this.finished = false;
  }

  private ensureHeader(): void throws Error {
    if (this.headerWritten) return;
    let hdr = new ByteBuffer(6);
    zstdWriteStreamHeader(hdr);
    this.out.writeView(hdr.toView());
    this.headerWritten = true;
  }

  private emitChunk(isLast: bool): void throws Error {
    this.ensureHeader();
    let encoded = zstdEncodeBlock(this.buf.data, this.buf.len, isLast);
    if (encoded.len > 0) {
      this.out.writeView(encoded.toView());
    }
    this.buf.clear();
  }

  write(data: u8*, len: usize): i32 throws Error {
    checkAlreadyFinished(this.finished, "zstd: encoder already finished" as u8*);
    if ((data as usize) == 0 || len == 0) return 0;
    let total = len as isize;
    let off: isize = 0;
    while (off < total) {
      let room = ZSTD_BLOCK_MAX - this.buf.len;
      let take = total - off;
      if (take > room) take = room;
      unsafe {
        this.buf.writeBytes(((data as usize) + (off as usize)) as u8*, take);
      }
      off += take;
      if (this.buf.len >= ZSTD_BLOCK_MAX) {
        this.emitChunk(false);
      }
    }
    return len as i32;
  }

  flush(): void throws Error {
    this.out.flush();
  }

  finish(): void throws Error {
    if (this.finished) return;
    this.emitChunk(true);
    this.out.flush();
    this.finished = true;
  }
}

// Pull-streaming RFC 8878 Zstandard decoder reading compressed blocks lazily from an `InputStream`.
export class ZstdDecoder implements InputStream {
  private state: StreamZstdState;

  constructor(input: InputStream, maxOutputBytes: isize = DEFAULT_MAX_INFLATE_BYTES) {
    this.state = new StreamZstdState(input, maxOutputBytes);
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    return this.state.read(buffer, len);
  }

  readAll(): ByteBuffer throws Error {
    let out = new ByteBuffer(STREAM_CHUNK_SIZE as isize);
    let tmp: u8* = 0 as u8*;
    unsafe {
      tmp = alloc(STREAM_CHUNK_SIZE) as u8*;
    }
    while (true) {
      let n = this.read(tmp, STREAM_CHUNK_SIZE);
      if (n <= 0) break;
      out.writeBytes(tmp, n as isize);
    }
    return out;
  }
}
