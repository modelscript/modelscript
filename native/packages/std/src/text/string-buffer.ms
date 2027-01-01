// SPDX-License-Identifier: AGPL-3.0-or-later
// Owned, growable, always NUL-terminated UTF-8 string builder (`StringBuffer`).
// Use `view()` for a zero-copy borrowed `String`, or `toString()` for an immutable copy.
import { allocUninit } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { growCapacity } from "@modelscript/std/core/num";
import { Closeable } from "@modelscript/std/core/closeable";
import { Display } from "@modelscript/std/core/ops";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String, Utf8CharIter, utf8EncodeChar } from "@modelscript/std/text/string";

function initStringBufferHeap(s: StringBuffer, c: isize): StringBuffer {
  unsafe {
    let b = Heap.allocate(sizeof(ByteBuffer)) as ByteBuffer;
    let data = Heap.allocate(c) as u8*;
    data[0] = 0u8;
    b.data = data;
    b.len = 0;
    b.cap = c;
    b.pool = 0;
    s.buffer = b;
    s.backingHeap = true;
    s.ownedBufHeader = true;
    return s;
  }
}

export class StringBuffer implements Closeable, Display {
  buffer: ByteBuffer;
  backingHeap: bool;
  ownedBufHeader: bool;

  constructor(cap: isize) {
    this.buffer = new ByteBuffer(cap + 1);
    this.buffer.writeByte(0);
    this.buffer.len = 0;
    this.backingHeap = false;
    this.ownedBufHeader = false;
  }

  // Construct a StringBuffer whose header, ByteBuffer header, and backing byte array
  // live on the TLSF `Heap` (0 arena bytes). `destructor()` reclaims backing storage.
  static withHeap(initCap: isize): StringBuffer {
    let c: isize = initCap + 1;
    if (c < 16) c = 16;
    unsafe {
      return initStringBufferHeap(Heap.allocate(sizeof(StringBuffer)) as StringBuffer, c);
    }
  }

  close(): void {
    this.free();
  }

  free(): void {
    if (this.backingHeap) {
      let b = this.buffer;
      if ((b as usize) != 0) {
        if ((b.data as usize) != 0) {
          Heap.deallocate(b.data as usize);
          b.data = 0 as u8*;
          b.len = 0;
          b.cap = 0;
        }
        if (this.ownedBufHeader) {
          Heap.deallocate(b as usize);
          this.buffer = 0 as ByteBuffer;
          this.ownedBufHeader = false;
        }
      }
      this.backingHeap = false;
    }
  }

  private ensureBuf(need: isize): void {
    if (need <= 0) return;
    let b = this.buffer;
    if (need <= b.cap - b.len) return;
    if (this.backingHeap) {
      let total = (b.len as usize) + (need as usize);
      let nc = growCapacity(b.cap as usize, total, 16) as isize;
      let nd: u8* = 0 as u8*;
      unsafe {
        nd = Heap.allocate(nc) as u8*;
      }
      if (b.len > 0 && (b.data as usize) != 0) {
        copyBytes(nd as usize, b.data as usize, b.len as usize);
      }
      if ((b.data as usize) != 0) {
        Heap.deallocate(b.data as usize);
      }
      b.data = nd;
      b.cap = nc;
      return;
    }
    b.ensure(need);
  }

  static fromView(view: String): StringBuffer {
    let s = new StringBuffer(view.len);
    s.append(view);
    return s;
  }

  static fromCString(text: u8*): StringBuffer {
    return StringBuffer.fromView(String.fromCString(text as usize));
  }

  len(): isize {
    return this.buffer.len;
  }

  isEmpty(): bool {
    return this.buffer.len == 0;
  }

  // Keeps the byte just past the end equal to 0 so `cString()` is always valid.
  terminate(): void {
    this.ensureBuf(1);
    unsafe {
      this.buffer.data[this.buffer.len] = 0u8;
    }
  }

  append(view: String): void {
    this.ensureBuf(view.len + 1);
    this.buffer.writeView(view);
    this.terminate();
  }

  appendCString(text: u8*): void {
    if ((text as usize) == 0) return;
    let n: isize = 0;
    unsafe {
      while (text[n] != 0u8) n += 1;
    }
    this.ensureBuf(n + 1);
    if (n > 0) this.buffer.writeBytes(text, n);
    this.terminate();
  }

  appendByte(value: i32): void {
    this.ensureBuf(2);
    this.buffer.writeByte(value);
    this.terminate();
  }

  appendChar(cp: i32): bool {
    this.ensureBuf(5);
    let n: isize = 0;
    unsafe {
      n = utf8EncodeChar(cp, ((this.buffer.data as usize) + (this.buffer.len as usize)) as u8*);
    }
    if (n <= 0) return false;
    this.buffer.len += n;
    this.terminate();
    return true;
  }

  appendI32(value: i32): void {
    this.ensureBuf(12);
    this.buffer.writeDecimalI32(value);
    this.terminate();
  }

  appendI64(value: i64): void {
    this.ensureBuf(22);
    this.buffer.writeDecimalI64(value);
    this.terminate();
  }

  appendBool(value: bool): void {
    this.ensureBuf(6);
    if (value) {
      this.buffer.writeBytes("true" as u8*, 4);
    } else {
      this.buffer.writeBytes("false" as u8*, 5);
    }
    this.terminate();
  }

  appendF64(value: f64, digits: i32): void {
    let d = digits;
    if (d < 0) d = 0;
    if (d > 15) d = 15;
    this.ensureBuf(40 + d);
    this.buffer.writeDecimalF64(value, digits);
    this.terminate();
  }

  clear(): void {
    this.buffer.len = 0;
    this.terminate();
  }

  // Borrowed view; invalidated by appends that grow or mutate the buffer.
  view(): String {
    return String.new(this.buffer.data as usize, this.buffer.len);
  }

  // Allocates an immutable copy of the current bytes so subsequent mutations never affect the returned `String`.
  toString(): String {
    let n = this.buffer.len;
    if (n <= 0) return String.new(0, 0);
    let dst = allocUninit(n as usize);
    copyBytes(dst, this.buffer.data as usize, n);
    return String.new(dst, n);
  }

  cString(): u8* {
    return this.buffer.data;
  }

  equals(other: String): bool {
    return this.view().equals(other);
  }

  isValidUtf8(): bool {
    return this.view().isValidUtf8();
  }

  charCount(): isize {
    return this.view().charCount();
  }

  codePointAt(charIdx: isize): i32 {
    return this.view().codePointAt(charIdx);
  }

  sliceChars(startChar: isize, endChar: isize): String {
    return this.view().sliceChars(startChar, endChar);
  }

  chars(): Utf8CharIter {
    return this.view().chars();
  }
}
