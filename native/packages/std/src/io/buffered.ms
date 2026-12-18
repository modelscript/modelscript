// SPDX-License-Identifier: AGPL-3.0-or-later
// Buffered streams: `BufferedInputStream` (read/readByte/readLine) and `BufferedOutputStream` (auto-flushing RAII).
import { copyBytes, moveBytes } from "@modelscript/std/mem/bytes";
import { Error, ERROR_KIND_UNEXPECTED_EOF } from "@modelscript/std/core/error";
import { Option, none, some } from "@modelscript/std/core/option";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { InputStream, OutputStream, writeAll } from "@modelscript/std/io/stream";

export class BufferedInputStream implements InputStream {
  private inner: InputStream;
  private data: u8*;
  private pos: isize;
  private filled: isize;
  private cap: isize;

  constructor(inner: InputStream, cap: isize) {
    this.inner = inner;
    this.cap = cap if cap > 0 else 4096;
    this.data = alloc(this.cap) as u8*;
    this.pos = 0;
    this.filled = 0;
  }

  private refill(): isize throws Error {
    this.pos = 0;
    let n = try this.inner.read(this.data, this.cap as usize);
    this.filled = n as isize;
    return this.filled;
  }

  read(buffer: u8*, count: usize): i32 throws Error {
    if (count == 0) return 0;
    if (this.pos >= this.filled) {
      if ((count as isize) >= this.cap) {
        return try this.inner.read(buffer, count);
      }
      let got = try this.refill();
      if (got <= 0) return 0;
    }
    let avail = this.filled - this.pos;
    let take = count as isize;
    if (avail < take) take = avail;
    copyBytes(buffer as usize, (this.data as usize) + (this.pos as usize), take as usize);
    this.pos += take;
    return take as i32;
  }

  // Returns the next byte, or `none` at EOF.
  readByte(): Option<u8> throws Error {
    if (this.pos >= this.filled) {
      let got = try this.refill();
      if (got <= 0) return none<u8>();
    }
    let b = this.data[this.pos];
    this.pos += 1;
    return some<u8>(b);
  }

  // Reads up to the next `\n` (stripped, along with optional `\r`), returning `none` at EOF.
  readLine(): Option<StringView> throws Error {
    let out = new ByteBuffer(64);
    let sawAny = false;
    while (true) {
      let opt = try this.readByte();
      if (!opt.isSome()) break;
      sawAny = true;
      let b = opt.unwrapOr(0u8);
      if (b == '\n') break;
      out.writeByte(b as i32);
    }
    if (!sawAny) return none<StringView>();
    if (out.len > 0 && out.data[out.len - 1] == '\r') out.len -= 1;
    return some<StringView>(out.toView());
  }
}

export class BufferedOutputStream implements OutputStream {
  private inner: OutputStream;
  private data: u8*;
  private len: isize;
  private cap: isize;

  constructor(inner: OutputStream, cap: isize) {
    this.inner = inner;
    this.cap = cap if cap > 0 else 4096;
    this.data = alloc(this.cap) as u8*;
    this.len = 0;
  }

  destructor() {
    if (this.len > 0) {
      try this.flush() catch (e) {};
    }
  }

  write(bytes: u8*, count: usize): i32 throws Error {
    if (count == 0) return 0;
    if ((count as isize) > this.cap) {
      try this.flush();
      return try writeAll(this.inner, StringView.new(bytes as usize, count as isize));
    }
    if (this.len + (count as isize) > this.cap) {
      try this.flush();
    }
    copyBytes((this.data as usize) + (this.len as usize), bytes as usize, count);
    this.len += count as isize;
    return count as i32;
  }

  // Pushes pending bytes to the inner stream and flushes it (even when no bytes are buffered).
  flush(): void throws Error {
    let written: isize = 0;
    while (written < this.len) {
      let n = try this.inner.write(((this.data as usize) + (written as usize)) as u8*, (this.len - written) as usize) catch (e) {
        if (written > 0) {
          let rem = this.len - written;
          moveBytes(this.data as usize, (this.data as usize) + (written as usize), rem as usize);
          this.len = rem;
        }
        throw e;
      };
      if (n <= 0) {
        if (written > 0) {
          let rem = this.len - written;
          moveBytes(this.data as usize, (this.data as usize) + (written as usize), rem as usize);
          this.len = rem;
        }
        throw Error.new(ERROR_KIND_UNEXPECTED_EOF, 0);
      }
      written += n as isize;
    }
    this.len = 0;
    try this.inner.flush();
  }
}
