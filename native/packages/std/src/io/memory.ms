// SPDX-License-Identifier: AGPL-3.0-or-later
// In-memory streams: write into a `ByteBuffer`, read from a `StringView`.
import { copyBytes } from "@modelscript/std/mem/bytes";
import { Error } from "@modelscript/std/core/error";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";

export class BufferOutputStream implements OutputStream {
  buffer: ByteBuffer;

  constructor(buffer: ByteBuffer) {
    this.buffer = buffer;
  }

  write(data: u8*, len: usize): i32 throws Error {
    this.buffer.writeBytes(data, len as isize);
    return len as i32;
  }

  flush(): void throws Error {}
}

export class SliceInputStream implements InputStream {
  source: StringView;
  position: isize;

  constructor(source: StringView) {
    this.source = source;
    this.position = 0;
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    let remaining = this.source.len - this.position;
    let n = remaining;
    if ((len as isize) < n) n = len as isize;
    if (n <= 0) return 0;
    copyBytes(buffer as usize, (this.source.data as usize) + (this.position as usize), n as usize);
    this.position += n;
    return n as i32;
  }
}
