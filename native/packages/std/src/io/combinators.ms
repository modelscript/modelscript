// SPDX-License-Identifier: AGPL-3.0-or-later
// Stream combinators: `LimitInputStream`, `TeeInputStream`, `MultiOutputStream`.
import { Vector } from "@modelscript/std/coll/vector";
import { Error } from "@modelscript/std/core/error";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";
import { String } from "@modelscript/std/text/string";

export class LimitInputStream implements InputStream {
  private inner: InputStream;
  private remaining: i64;

  constructor(inner: InputStream, limit: i64) {
    this.inner = inner;
    this.remaining = limit if limit > (0 as i64) else (0 as i64);
  }

  bytesRemaining(): i64 {
    return this.remaining;
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    if (this.remaining <= (0 as i64) || len == (0 as usize)) return 0;
    let take: usize = len if (len as i64) <= this.remaining else (this.remaining as usize);
    let n = this.inner.read(buffer, take);
    if (n > 0) this.remaining -= n as i64;
    return n;
  }
}

export class TeeInputStream implements InputStream {
  private inner: InputStream;
  private sink: OutputStream;

  constructor(inner: InputStream, sink: OutputStream) {
    this.inner = inner;
    this.sink = sink;
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    let n = this.inner.read(buffer, len);
    if (n > 0) {
      this.sink.writeView(String.new(buffer as usize, n as isize));
    }
    return n;
  }
}

class OutputSinkSlot {
  stream: OutputStream;

  constructor(stream: OutputStream) {
    this.stream = stream;
  }
}

export class MultiOutputStream implements OutputStream {
  private sinks: Vector<OutputSinkSlot>;

  constructor(cap: isize = 4) {
    this.sinks = new Vector<OutputSinkSlot>(cap if cap > 0 else 4);
  }

  add(sink: OutputStream): MultiOutputStream {
    this.sinks.push(new OutputSinkSlot(sink));
    return this;
  }

  count(): isize {
    return this.sinks.len;
  }

  write(data: u8*, len: usize): i32 throws Error {
    if (len == (0 as usize)) return 0;
    let view = String.new(data as usize, len as isize);
    for (let i: isize = 0; i < this.sinks.len; i += 1) {
      this.sinks.get(i).stream.writeView(view);
    }
    return len as i32;
  }

  flush(): void throws Error {
    for (let i: isize = 0; i < this.sinks.len; i += 1) {
      this.sinks.get(i).stream.flush();
    }
  }
}
