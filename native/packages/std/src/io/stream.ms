// SPDX-License-Identifier: AGPL-3.0-or-later
// Stream types and helpers (`@modelscript/std/io/stream`).
//
// `InputStream` / `OutputStream` are real interface types with `throws Error` error-return semantics.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

export interface Seek {
  // Repositions the stream relative to `whence` (0 = Start, 1 = Current, 2 = End).
  seek(offset: i64, whence: i32): i64 throws Error;
  // Returns the current stream offset in bytes.
  position(): i64 throws Error;
  // Resets the stream offset to 0.
  rewind(): i64 throws Error;
}

export interface InputStream {
  // Reads at most `len` bytes. Returns the count (0 = end of stream).
  read(buffer: u8*, len: usize): i32 throws Error;

  // Reads into a fat byte slice. Returns the count (0 = end of stream).
  readSlice(buffer: u8[]): i32 throws Error {
    return this.read(buffer.data, buffer.len as usize);
  }

  // Fills exactly `len` bytes, or throws `UnexpectedEof`.
  readExact(buffer: u8*, len: usize): i32 throws Error {
    let done: usize = 0;
    while (done < len) {
      let ptr: u8* = 0 as u8*;
      unsafe {
        ptr = ((buffer as usize) + done) as u8*;
      }
      let n = this.read(ptr, len - done);
      if (n <= 0) throw Error.new(ErrorKind.UnexpectedEof, 0);
      done += n as usize;
    }
    return done as i32;
  }

  // Fills the entire fat byte slice, or throws `UnexpectedEof`.
  readExactSlice(buffer: u8[]): i32 throws Error {
    return this.readExact(buffer.data, buffer.len as usize);
  }

  // Reads until end of stream into a NUL-terminated arena buffer.
  readToEnd(): String throws Error {
    let buffer = new ByteBuffer(4096);
    while (true) {
      buffer.ensure(4096);
      let dst: u8* = 0 as u8*;
      unsafe {
        dst = ((buffer.data as usize) + (buffer.len as usize)) as u8*;
      }
      let n = this.read(dst, 4096);
      if (n <= 0) break;
      buffer.len += n as isize;
    }
    buffer.writeByte(0);
    buffer.len -= 1;
    return buffer.toView();
  }

  // Reads until end of stream and returns a `String` (alias for `readToEnd`).
  readAllToView(): String throws Error {
    return this.readToEnd();
  }
}

export interface OutputStream {
  // Writes up to `len` bytes. Returns the count accepted.
  write(data: u8*, len: usize): i32 throws Error;
  flush(): void throws Error;

  // Writes bytes from a fat byte slice. Returns the count accepted.
  writeSlice(bytes: u8[]): i32 throws Error {
    return this.write(bytes.data, bytes.len as usize);
  }

  // Writes every byte of `view`, looping over short writes.
  writeView(view: String): i32 throws Error {
    let done: isize = 0;
    while (done < view.len) {
      let src: u8* = 0 as u8*;
      unsafe {
        src = ((view.data as usize) + (done as usize)) as u8*;
      }
      let n = this.write(src, (view.len - done) as usize);
      if (n <= 0) throw Error.new(ErrorKind.UnexpectedEof, 0);
      done += n as isize;
    }
    return done as i32;
  }

  // Writes `view` followed by `\n`.
  writeLine(view: String): i32 throws Error {
    let n1 = this.writeView(view);
    let n2 = this.writeView("\n");
    return n1 + n2;
  }
}

// Writes every byte of `view`, looping over short writes.
export function writeAll(output: OutputStream, view: String): i32 throws Error {
  return output.writeView(view);
}

export function writeCString(output: OutputStream, text: u8*): i32 throws Error {
  return output.writeView(String.fromCString(text as usize));
}

// Writes `view` followed by `\n`.
export function writeLine(output: OutputStream, view: String): i32 throws Error {
  return output.writeLine(view);
}

// Fills exactly `len` bytes, or throws `UnexpectedEof`.
export function readExact(input: InputStream, buffer: u8*, len: usize): i32 throws Error {
  return input.readExact(buffer, len);
}

// Reads until end of stream into a NUL-terminated arena buffer.
export function readToEnd(input: InputStream): String throws Error {
  return input.readToEnd();
}

// Reads until end of stream into a `String`.
export function readAllToView(input: InputStream): String throws Error {
  return input.readAllToView();
}

// Copies `input` to `output` until end of stream. Returns the number of bytes copied.
export function copyStream(input: InputStream, output: OutputStream): i64 throws Error {
  let chunk: u8* = 0 as u8*;
  unsafe {
    chunk = alloc(4096) as u8*;
  }
  let total: i64 = 0;
  while (true) {
    let n = input.read(chunk, 4096);
    if (n <= 0) break;
    output.writeView(String.new(chunk as usize, n as isize));
    total += n as i64;
  }
  return total;
}
