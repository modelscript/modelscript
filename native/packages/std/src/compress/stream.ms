// SPDX-License-Identifier: AGPL-3.0-or-later
// Streaming DEFLATE / gzip encoder and decoder wrappers over `InputStream` / `OutputStream`
// (`@modelscript/std/compress/stream`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { DEFAULT_MAX_INFLATE_BYTES, deflateRaw, inflateRawWithLimit } from "./deflate";
import { gzipCompress, gzipDecompressWithLimit } from "./gzip";

const STREAM_CHUNK_SIZE: usize = 4096;

function drainInputStream(input: InputStream): ByteBuffer throws Error {
  let buf = new ByteBuffer(STREAM_CHUNK_SIZE as isize);
  let tmp: u8* = 0 as u8*;
  unsafe {
    tmp = alloc(STREAM_CHUNK_SIZE) as u8*;
  }
  while (true) {
    let n = input.read(tmp, STREAM_CHUNK_SIZE);
    if (n <= 0) break;
    buf.writeBytes(tmp, n as isize);
  }
  return buf;
}

function readFromBuffer(buf: ByteBuffer, pos: isize, out: u8*, len: usize): i32 {
  let rem = buf.len - pos;
  if (rem <= 0 || len == 0 || (out as usize) == 0) return 0;
  let take = rem;
  if ((len as isize) < take) take = len as isize;
  copyBytes(out as usize, (buf.data as usize) + (pos as usize), take as usize);
  return take as i32;
}

function checkAlreadyFinished(finished: bool, msg: u8*): void throws Error {
  if (finished) {
    throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString(msg as usize));
  }
}

// Streaming raw RFC 1951 DEFLATE encoder writing compressed bytes to an `OutputStream` on `finish()`.
export class DeflateEncoder implements OutputStream {
  private out: OutputStream;
  private buf: ByteBuffer;
  private finished: bool;

  constructor(out: OutputStream) {
    this.out = out;
    this.buf = new ByteBuffer(1024);
    this.finished = false;
  }

  write(data: u8*, len: usize): i32 throws Error {
    checkAlreadyFinished(this.finished, "deflate: encoder already finished" as u8*);
    if ((data as usize) == 0 || len == 0) return 0;
    this.buf.writeBytes(data, len as isize);
    return len as i32;
  }

  flush(): void throws Error {
    this.out.flush();
  }

  finish(): void throws Error {
    if (this.finished) return;
    let compressed = deflateRaw(this.buf.data, this.buf.len);
    if (compressed.len > 0) {
      this.out.writeView(compressed.toView());
    }
    this.out.flush();
    this.buf.clear();
    this.finished = true;
  }
}

// Streaming raw RFC 1951 INFLATE decoder reading compressed bytes from an `InputStream`.
export class InflateDecoder implements InputStream {
  private input: InputStream;
  private maxOutputBytes: isize;
  private decoded: ByteBuffer;
  private pos: isize;
  private loaded: bool;

  constructor(input: InputStream, maxOutputBytes: isize = DEFAULT_MAX_INFLATE_BYTES) {
    this.input = input;
    this.maxOutputBytes = maxOutputBytes;
    this.decoded = new ByteBuffer(0);
    this.pos = 0;
    this.loaded = false;
  }

  private ensureDecoded(): void throws Error {
    if (this.loaded) return;
    let raw = drainInputStream(this.input);
    this.decoded = inflateRawWithLimit(raw.data, raw.len, this.maxOutputBytes);
    this.pos = 0;
    this.loaded = true;
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    this.ensureDecoded();
    let n = readFromBuffer(this.decoded, this.pos, buffer, len);
    this.pos += n as isize;
    return n;
  }

  readAll(): ByteBuffer throws Error {
    this.ensureDecoded();
    let rem = this.decoded.len - this.pos;
    if (rem <= 0) return new ByteBuffer(0);
    let out = new ByteBuffer(rem);
    unsafe {
      out.writeBytes(((this.decoded.data as usize) + (this.pos as usize)) as u8*, rem);
    }
    this.pos = this.decoded.len;
    return out;
  }
}

// Streaming RFC 1952 gzip encoder writing compressed bytes to an `OutputStream` on `finish()`.
export class GzipEncoder implements OutputStream {
  private out: OutputStream;
  private buf: ByteBuffer;
  private finished: bool;

  constructor(out: OutputStream) {
    this.out = out;
    this.buf = new ByteBuffer(1024);
    this.finished = false;
  }

  write(data: u8*, len: usize): i32 throws Error {
    checkAlreadyFinished(this.finished, "gzip: encoder already finished" as u8*);
    if ((data as usize) == 0 || len == 0) return 0;
    this.buf.writeBytes(data, len as isize);
    return len as i32;
  }

  flush(): void throws Error {
    this.out.flush();
  }

  finish(): void throws Error {
    if (this.finished) return;
    let compressed = gzipCompress(this.buf.data, this.buf.len);
    if (compressed.len > 0) {
      this.out.writeView(compressed.toView());
    }
    this.out.flush();
    this.buf.clear();
    this.finished = true;
  }
}

// Streaming RFC 1952 gzip decoder reading compressed bytes from an `InputStream`.
export class GzipDecoder implements InputStream {
  private input: InputStream;
  private maxOutputBytes: isize;
  private decoded: ByteBuffer;
  private pos: isize;
  private loaded: bool;

  constructor(input: InputStream, maxOutputBytes: isize = DEFAULT_MAX_INFLATE_BYTES) {
    this.input = input;
    this.maxOutputBytes = maxOutputBytes;
    this.decoded = new ByteBuffer(0);
    this.pos = 0;
    this.loaded = false;
  }

  private ensureDecoded(): void throws Error {
    if (this.loaded) return;
    let raw = drainInputStream(this.input);
    this.decoded = gzipDecompressWithLimit(raw.data, raw.len, this.maxOutputBytes);
    this.pos = 0;
    this.loaded = true;
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    this.ensureDecoded();
    let n = readFromBuffer(this.decoded, this.pos, buffer, len);
    this.pos += n as isize;
    return n;
  }

  readAll(): ByteBuffer throws Error {
    this.ensureDecoded();
    let rem = this.decoded.len - this.pos;
    if (rem <= 0) return new ByteBuffer(0);
    let out = new ByteBuffer(rem);
    unsafe {
      out.writeBytes(((this.decoded.data as usize) + (this.pos as usize)) as u8*, rem);
    }
    this.pos = this.decoded.len;
    return out;
  }
}
