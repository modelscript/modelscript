// SPDX-License-Identifier: AGPL-3.0-or-later
// Stream types and helpers (`@modelscript/std/io/stream`).
//
// `InputStream` / `OutputStream` are real interface types with `throws Error` error-return semantics.
import { Error, ERROR_KIND_UNEXPECTED_EOF } from "@modelscript/std/core/error";
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";

export interface InputStream {
  // Reads at most `len` bytes. Returns the count (0 = end of stream).
  read(buffer: u8*, len: usize): i32 throws Error;
}

export interface OutputStream {
  // Writes up to `len` bytes. Returns the count accepted.
  write(data: u8*, len: usize): i32 throws Error;
  flush(): void throws Error;
}

// Writes every byte of `view`, looping over short writes.
export function writeAll(output: OutputStream, view: StringView): i32 throws Error {
  let done: isize = 0;
  while (done < view.len) {
    let n = try output.write(((view.data as usize) + (done as usize)) as u8*, (view.len - done) as usize);
    if (n <= 0) throw Error.new(ERROR_KIND_UNEXPECTED_EOF, 0);
    done += n as isize;
  }
  return done as i32;
}

export function writeCString(output: OutputStream, text: u8*): i32 throws Error {
  return try writeAll(output, StringView.fromCString(text as usize));
}

// Writes `view` followed by `\n`.
export function writeLine(output: OutputStream, view: StringView): i32 throws Error {
  let n1 = try writeAll(output, view);
  let n2 = try writeAll(output, StringView.fromCString("\n" as usize));
  return n1 + n2;
}

// Fills exactly `len` bytes, or throws `UnexpectedEof`.
export function readExact(input: InputStream, buffer: u8*, len: usize): i32 throws Error {
  let done: usize = 0;
  while (done < len) {
    let n = try input.read(((buffer as usize) + done) as u8*, len - done);
    if (n <= 0) throw Error.new(ERROR_KIND_UNEXPECTED_EOF, 0);
    done += n as usize;
  }
  return done as i32;
}

// Reads until end of stream into a NUL-terminated arena buffer.
export function readToEnd(input: InputStream): StringView throws Error {
  let buffer = new ByteBuffer(4096);
  while (true) {
    buffer.ensure(4096);
    let n = try input.read(((buffer.data as usize) + (buffer.len as usize)) as u8*, 4096);
    if (n <= 0) break;
    buffer.len += n as isize;
  }
  buffer.writeByte(0);
  buffer.len -= 1;
  return buffer.toView();
}

// Copies `input` to `output` until end of stream. Returns the number of bytes copied.
export function copyStream(input: InputStream, output: OutputStream): i64 throws Error {
  let mark = scratchMark();
  defer scratchReset(mark);
  let chunk = scratchAlloc(4096) as u8*;
  let total: i64 = 0;
  while (true) {
    let n = try input.read(chunk, 4096);
    if (n <= 0) break;
    try writeAll(output, StringView.new(chunk as usize, n as isize));
    total += n as i64;
  }
  return total;
}
