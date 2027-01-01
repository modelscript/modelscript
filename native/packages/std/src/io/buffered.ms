// SPDX-License-Identifier: AGPL-3.0-or-later
// Buffered streams: `BufferedInputStream` (read/readByte/readLine) and `BufferedOutputStream` (auto-flushing RAII).
import { Closeable } from "@modelscript/std/core/closeable";
import { copyBytes, moveBytes } from "@modelscript/std/mem/bytes";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";

export class BufferedInputStream implements InputStream {
  private inner: InputStream;
  private data: u8*;
  private pos: isize;
  private filled: isize;
  private cap: isize;

  constructor(inner: InputStream, cap: isize) {
    this.inner = inner;
    this.cap = cap if cap > 0 else 4096;
    unsafe {
      this.data = alloc(this.cap) as u8*;
    }
    this.pos = 0;
    this.filled = 0;
  }

  private refill(): isize throws Error {
    this.pos = 0;
    let n = this.inner.read(this.data, this.cap as usize);
    this.filled = n as isize;
    return this.filled;
  }

  read(buffer: u8*, count: usize): i32 throws Error {
    if (count == 0) return 0;
    if (this.pos >= this.filled) {
      if (count >= (this.cap as usize)) {
        return this.inner.read(buffer, count);
      }
      let got = this.refill();
      if (got <= 0) return 0;
    }
    let avail = (this.filled - this.pos) as usize;
    let take = avail if avail < count else count;
    copyBytes(buffer as usize, (this.data as usize) + (this.pos as usize), take);
    this.pos += take as isize;
    return take as i32;
  }

  // Returns the next byte, or `null` at EOF.
  readByte(): u8? throws Error {
    if (this.pos >= this.filled) {
      let got = this.refill();
      if (got <= 0) return null;
    }
    let b: u8 = 0u8;
    unsafe {
      b = this.data[this.pos];
    }
    this.pos += 1;
    return b;
  }

  // Reads up to the next `\n` (stripped, along with optional `\r`), returning `null` at EOF.
  readLine(): String? throws Error {
    let out = new ByteBuffer(64);
    let sawAny = false;
    while (true) {
      let b = this.readByte();
      if (b == null) break;
      sawAny = true;
      if (b == '\n') break;
      out.writeByte(b as i32);
    }
    if (!sawAny) return null;
    unsafe {
      if (out.len > 0 && out.data[out.len - 1] == '\r') out.len -= 1;
    }
    return out.toView();
  }

  // Returns an iterator yielding each line until EOF (`null`).
  lines(): LinesIter {
    return new LinesIter(this);
  }
}

export class LinesIter {
  private stream: BufferedInputStream;

  constructor(stream: BufferedInputStream) {
    this.stream = stream;
  }

  next(): String? throws Error {
    let line = this.stream.readLine();
    if (line == null) return null;
    return line;
  }
}

export class BufferedOutputStream implements Closeable, OutputStream {
  private inner: OutputStream;
  private data: u8*;
  private len: isize;
  private cap: isize;

  constructor(inner: OutputStream, cap: isize) {
    this.inner = inner;
    this.cap = cap if cap > 0 else 4096;
    unsafe {
      this.data = alloc(this.cap) as u8*;
    }
    this.len = 0;
  }

  close(): void {
    if (this.len > 0) {
      this.flush() catch (e) {};
    }
  }

  write(bytes: u8*, count: usize): i32 throws Error {
    if (count == 0) return 0;
    if (count > (this.cap as usize)) {
      this.flush();
      return this.inner.write(bytes, count);
    }
    if (count > ((this.cap - this.len) as usize)) {
      this.flush();
    }
    copyBytes((this.data as usize) + (this.len as usize), bytes as usize, count);
    this.len += count as isize;
    return count as i32;
  }

  // Pushes pending bytes to the inner stream and flushes it (even when no bytes are buffered).
  flush(): void throws Error {
    let written: isize = 0;
    while (written < this.len) {
      let ptr: u8* = 0 as u8*;
      unsafe {
        ptr = ((this.data as usize) + (written as usize)) as u8*;
      }
      let n = this.inner.write(ptr, (this.len - written) as usize) catch (e) {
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
        throw Error.new(ErrorKind.UnexpectedEof, 0);
      }
      written += n as isize;
    }
    this.len = 0;
    this.inner.flush();
  }
}
