// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-copy RFC 8949 CBOR encoder and pull decoder (`@modelscript/std/data/cbor`).
// Canonical shortest-length integer encoding, IEEE-754 big-endian floats (`0xfb` / `0xfa`),
// and borrowed `String` / `Slice<u8>` decoding directly over caller memory.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String, isValidUtf8Bytes } from "@modelscript/std/text/string";

const MAX_CBOR_DEPTH: i32 = 128;
const MAX_I64_AS_U64: u64 = 0x7fffffffffffffffu64;

export enum CborKind {
  Uint = 0,
  Nint = 1,
  Bytes = 2,
  Text = 3,
  Array = 4,
  Map = 5,
  Bool = 6,
  Null = 7,
  Float64 = 8,
  Eof = 9,
}

function cborErr(kind: i32, pos: isize, msg: u8*): Error {
  return Error.withMessage(kind, pos as i32, String.fromCString(msg as usize));
}

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

// Canonical RFC 8949 CBOR encoder backed by an arena-growable `ByteBuffer`.
export class CborWriter {
  private buf: ByteBuffer;

  constructor() {
    this.buf = new ByteBuffer(64);
  }

  private writeHead(major: u8, arg: u64): void {
    let prefix = ((major as i32) << 5) & 0xe0;
    if (arg < 24u64) {
      this.buf.writeByte(prefix | (arg as i32));
    } else if (arg <= 0xffu64) {
      this.buf.ensure(2);
      unsafe {
        let p = this.buf.data;
        let off = this.buf.len;
        p[off] = (prefix | 24) as u8;
        p[off + 1] = arg as u8;
        this.buf.len = off + 2;
      }
    } else if (arg <= 0xffffu64) {
      this.buf.ensure(3);
      unsafe {
        let p = this.buf.data;
        let off = this.buf.len;
        p[off] = (prefix | 25) as u8;
        p[off + 1] = (arg >> 8u64) as u8;
        p[off + 2] = arg as u8;
        this.buf.len = off + 3;
      }
    } else if (arg <= 0xffffffffu64) {
      this.buf.ensure(5);
      unsafe {
        let p = this.buf.data;
        let off = this.buf.len;
        p[off] = (prefix | 26) as u8;
        p[off + 1] = (arg >> 24u64) as u8;
        p[off + 2] = (arg >> 16u64) as u8;
        p[off + 3] = (arg >> 8u64) as u8;
        p[off + 4] = arg as u8;
        this.buf.len = off + 5;
      }
    } else {
      this.buf.ensure(9);
      unsafe {
        let p = this.buf.data;
        let off = this.buf.len;
        p[off] = (prefix | 27) as u8;
        p[off + 1] = (arg >> 56u64) as u8;
        p[off + 2] = (arg >> 48u64) as u8;
        p[off + 3] = (arg >> 40u64) as u8;
        p[off + 4] = (arg >> 32u64) as u8;
        p[off + 5] = (arg >> 24u64) as u8;
        p[off + 6] = (arg >> 16u64) as u8;
        p[off + 7] = (arg >> 8u64) as u8;
        p[off + 8] = arg as u8;
        this.buf.len = off + 9;
      }
    }
  }

  writeU64(v: u64): void {
    this.writeHead(0u8, v);
  }

  writeI64(v: i64): void {
    if (v >= (0 as i64)) {
      this.writeHead(0u8, v as u64);
    } else {
      // Exact two's-complement `-1 - v` without signed overflow (handles INT64_MIN).
      let n = ~(v as u64);
      this.writeHead(1u8, n);
    }
  }

  writeF64(v: f64): void {
    this.buf.ensure(9);
    unsafe {
      let p = this.buf.data;
      let off = this.buf.len;
      p[off] = 0xfbu8;
      let i0 = off + 1;
      store<f64>((p as usize) + (i0 as usize), v);
      // Little-endian host representation -> RFC 8949 big-endian network order.
      let b0 = p[i0];
      let b1 = p[i0 + 1];
      let b2 = p[i0 + 2];
      let b3 = p[i0 + 3];
      p[i0] = p[i0 + 7];
      p[i0 + 1] = p[i0 + 6];
      p[i0 + 2] = p[i0 + 5];
      p[i0 + 3] = p[i0 + 4];
      p[i0 + 4] = b3;
      p[i0 + 5] = b2;
      p[i0 + 6] = b1;
      p[i0 + 7] = b0;
      this.buf.len = off + 9;
    }
  }

  writeBool(v: bool): void {
    this.buf.writeByte(0xf5 if v else 0xf4);
  }

  writeNull(): void {
    this.buf.writeByte(0xf6);
  }

  writeBytes(data: u8*, len: isize): void {
    let n: isize = len if len > 0 else 0;
    this.writeHead(2u8, n as u64);
    if (n > 0) {
      this.buf.writeBytes(data, n);
    }
  }

  writeText(sv: String): void {
    let n: isize = sv.len if sv.len > 0 else 0;
    this.writeHead(3u8, n as u64);
    if (n > 0) {
      this.buf.writeBytes(sv.data, n);
    }
  }

  writeArrayHeader(len: u64): void {
    this.writeHead(4u8, len);
  }

  writeMapHeader(pairs: u64): void {
    this.writeHead(5u8, pairs);
  }

  toBytes(): Slice<u8> {
    return Slice<u8> { data: this.buf.data, len: this.buf.len };
  }

  len(): isize {
    return this.buf.len;
  }

  clear(): void {
    this.buf.clear();
  }
}

// Zero-copy RFC 8949 CBOR pull decoder over a borrowed byte buffer.
// `readText()` and `readBytes()` return views pointing directly into `data`.
export class CborReader {
  data: u8*;
  len: isize;
  pos: isize;
  private scratch: u8*;

  constructor(data: u8*, len: isize) {
    this.data = data;
    this.len = len if (len > 0 && (data as usize) != 0) else 0;
    this.pos = 0;
    unsafe {
      this.scratch = alloc(8) as u8*;
    }
  }

  peekKind(): CborKind {
    if (this.pos >= this.len || (this.data as usize) == 0) {
      return CborKind.Eof;
    }
    let ib = byteAt(this.data, this.pos) as i32;
    let major = (ib >> 5) & 7;
    if (major == 0) return CborKind.Uint;
    if (major == 1) return CborKind.Nint;
    if (major == 2) return CborKind.Bytes;
    if (major == 3) return CborKind.Text;
    if (major == 4) return CborKind.Array;
    if (major == 5) return CborKind.Map;
    if (major == 7) {
      let ai = ib & 31;
      if (ai == 20 || ai == 21) return CborKind.Bool;
      if (ai == 22) return CborKind.Null;
      if (ai == 25 || ai == 26 || ai == 27) return CborKind.Float64;
    }
    return CborKind.Eof;
  }

  private readArg(expectedMajor: i32): u64 throws Error {
    if (this.pos >= this.len) {
      throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: unexpected end of input" as u8*);
    }
    let ib = byteAt(this.data, this.pos) as i32;
    let major = (ib >> 5) & 7;
    if (major != expectedMajor) {
      throw cborErr(ErrorKind.InvalidInput, this.pos, "cbor: unexpected major type" as u8*);
    }
    let ai = ib & 31;
    let rem = this.len - this.pos;
    if (ai < 24) {
      this.pos += 1;
      return ai as u64;
    }
    if (ai == 24) {
      if (rem < 2) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated uint8 argument" as u8*);
      }
      let v = byteAt(this.data, this.pos + 1) as u64;
      this.pos += 2;
      return v;
    }
    if (ai == 25) {
      if (rem < 3) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated uint16 argument" as u8*);
      }
      let p = this.pos + 1;
      let d = this.data;
      unsafe {
        let v = ((d[p] as u64) << 8u64) | (d[p + 1] as u64);
        this.pos += 3;
        return v;
      }
    }
    if (ai == 26) {
      if (rem < 5) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated uint32 argument" as u8*);
      }
      let p = this.pos + 1;
      let d = this.data;
      unsafe {
        let v = ((d[p] as u64) << 24u64)
          | ((d[p + 1] as u64) << 16u64)
          | ((d[p + 2] as u64) << 8u64)
          | (d[p + 3] as u64);
        this.pos += 5;
        return v;
      }
    }
    if (ai == 27) {
      if (rem < 9) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated uint64 argument" as u8*);
      }
      let p = this.pos + 1;
      let d = this.data;
      unsafe {
        let v = ((d[p] as u64) << 56u64)
          | ((d[p + 1] as u64) << 48u64)
          | ((d[p + 2] as u64) << 40u64)
          | ((d[p + 3] as u64) << 32u64)
          | ((d[p + 4] as u64) << 24u64)
          | ((d[p + 5] as u64) << 16u64)
          | ((d[p + 6] as u64) << 8u64)
          | (d[p + 7] as u64);
        this.pos += 9;
        return v;
      }
    }
    if (ai == 31) {
      throw cborErr(ErrorKind.InvalidInput, this.pos, "cbor: indefinite length not supported" as u8*);
    }
    throw cborErr(ErrorKind.InvalidInput, this.pos, "cbor: invalid additional info" as u8*);
  }

  readU64(): u64 throws Error {
    return this.readArg(0);
  }

  readI64(): i64 throws Error {
    if (this.pos >= this.len) {
      throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: unexpected end of input" as u8*);
    }
    let savedPos = this.pos;
    let major = ((byteAt(this.data, this.pos) as i32) >> 5) & 7;
    if (major == 0) {
      let u = this.readArg(0);
      if (u > MAX_I64_AS_U64) {
        this.pos = savedPos;
        throw cborErr(ErrorKind.InvalidInput, this.pos, "cbor: uint overflows i64" as u8*);
      }
      return u as i64;
    }
    if (major == 1) {
      let n = this.readArg(1);
      if (n > MAX_I64_AS_U64) {
        this.pos = savedPos;
        throw cborErr(ErrorKind.InvalidInput, this.pos, "cbor: nint underflows i64" as u8*);
      }
      return (-1 as i64) - (n as i64);
    }
    throw cborErr(ErrorKind.InvalidInput, this.pos, "cbor: expected integer" as u8*);
  }

  readF64(): f64 throws Error {
    if (this.pos >= this.len) {
      throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: unexpected end of input" as u8*);
    }
    let ib = byteAt(this.data, this.pos) as i32;
    let rem = this.len - this.pos;
    if (ib == 0xfb) {
      if (rem < 9) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated float64" as u8*);
      }
      let p = this.pos + 1;
      unsafe {
        let d = this.data;
        let s = this.scratch;
        s[0] = d[p + 7];
        s[1] = d[p + 6];
        s[2] = d[p + 5];
        s[3] = d[p + 4];
        s[4] = d[p + 3];
        s[5] = d[p + 2];
        s[6] = d[p + 1];
        s[7] = d[p];
        this.pos += 9;
        return load<f64>(s as usize);
      }
    }
    if (ib == 0xfa) {
      if (rem < 5) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated float32" as u8*);
      }
      let p = this.pos + 1;
      unsafe {
        let d = this.data;
        let s = this.scratch;
        s[0] = d[p + 3];
        s[1] = d[p + 2];
        s[2] = d[p + 1];
        s[3] = d[p];
        this.pos += 5;
        return (load<f32>(s as usize)) as f64;
      }
    }
    if (ib == 0xf9) {
      if (rem < 3) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated float16" as u8*);
      }
      let p = this.pos + 1;
      unsafe {
        let d = this.data;
        let h = ((d[p] as u32) << (8 as u32)) | (d[p + 1] as u32);
        this.pos += 3;
        let sign = ((h >> (15 as u32)) & (1 as u32)) as u64;
        let exp = ((h >> (10 as u32)) & (0x1f as u32)) as i32;
        let frac = (h & (0x3ff as u32)) as u64;
        let bits: u64 = 0 as u64;
        if (exp == 0) {
          if (frac == (0 as u64)) {
            bits = sign << (63 as u64);
          } else {
            let e = -14;
            let f = frac;
            while ((f & (0x400 as u64)) == (0 as u64)) {
              f = f << (1 as u64);
              e -= 1;
            }
            f = f & (0x3ff as u64);
            let fExp = ((e + 1023) as u64) << (52 as u64);
            bits = (sign << (63 as u64)) | fExp | (f << (42 as u64));
          }
        } else if (exp == 31) {
          let fFrac = (0x0008000000000000 as u64) if frac != (0 as u64) else (0 as u64);
          bits = (sign << (63 as u64)) | (0x7ff0000000000000 as u64) | fFrac;
        } else {
          let fExp = ((exp + 1008) as u64) << (52 as u64);
          bits = (sign << (63 as u64)) | fExp | (frac << (42 as u64));
        }
        store<u64>(this.scratch as usize, bits);
        return load<f64>(this.scratch as usize);
      }
    }
    throw cborErr(ErrorKind.InvalidInput, this.pos, "cbor: expected float64, float32, or float16" as u8*);
  }

  readBool(): bool throws Error {
    if (this.pos >= this.len) {
      throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: unexpected end of input" as u8*);
    }
    let ib = byteAt(this.data, this.pos) as i32;
    if (ib == 0xf5) {
      this.pos += 1;
      return true;
    }
    if (ib == 0xf4) {
      this.pos += 1;
      return false;
    }
    throw cborErr(ErrorKind.InvalidInput, this.pos, "cbor: expected bool" as u8*);
  }

  readNull(): void throws Error {
    if (this.pos >= this.len) {
      throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: unexpected end of input" as u8*);
    }
    if ((byteAt(this.data, this.pos) as i32) != 0xf6) {
      throw cborErr(ErrorKind.InvalidInput, this.pos, "cbor: expected null" as u8*);
    }
    this.pos += 1;
  }

  readBytes(): Slice<u8> throws Error {
    let savedPos = this.pos;
    let nU64 = this.readArg(2);
    let rem = (this.len - this.pos) as u64;
    if (nU64 > rem) {
      this.pos = savedPos;
      throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated byte string" as u8*);
    }
    let n = nU64 as isize;
    unsafe {
      let ptr = ((this.data as usize) + (this.pos as usize)) as u8*;
      this.pos += n;
      return Slice<u8> { data: ptr, len: n };
    }
  }

  readText(): String throws Error {
    let savedPos = this.pos;
    let nU64 = this.readArg(3);
    let rem = (this.len - this.pos) as u64;
    if (nU64 > rem) {
      this.pos = savedPos;
      throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated text string" as u8*);
    }
    let n = nU64 as isize;
    let ptr: u8* = 0 as u8*;
    unsafe {
      ptr = ((this.data as usize) + (this.pos as usize)) as u8*;
    }
    if (n > 0 && !isValidUtf8Bytes(ptr, n)) {
      this.pos = savedPos;
      throw cborErr(ErrorKind.InvalidInput, this.pos, "cbor: invalid utf-8 text string" as u8*);
    }
    this.pos += n;
    return String.new(ptr as usize, n);
  }

  readArrayLen(): u64 throws Error {
    return this.readArg(4);
  }

  readMapLen(): u64 throws Error {
    return this.readArg(5);
  }

  private skipValueDepth(depth: i32): void throws Error {
    if (depth > MAX_CBOR_DEPTH) {
      throw cborErr(ErrorKind.InvalidInput, this.pos, "cbor: nesting depth exceeded" as u8*);
    }
    if (this.pos >= this.len) {
      throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: unexpected end of input" as u8*);
    }
    let ib = byteAt(this.data, this.pos) as i32;
    let major = (ib >> 5) & 7;
    if (major == 0 || major == 1) {
      let _v = this.readArg(major);
      return;
    }
    if (major == 2 || major == 3) {
      let nU64 = this.readArg(major);
      let rem = (this.len - this.pos) as u64;
      if (nU64 > rem) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated string payload" as u8*);
      }
      this.pos += nU64 as isize;
      return;
    }
    if (major == 4) {
      let count = this.readArg(4);
      let rem = (this.len - this.pos) as u64;
      if (count > rem) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated array" as u8*);
      }
      let i: u64 = 0u64;
      while (i < count) {
        this.skipValueDepth(depth + 1);
        i += 1u64;
      }
      return;
    }
    if (major == 5) {
      let pairs = this.readArg(5);
      let rem = (this.len - this.pos) as u64;
      if (pairs > rem / 2u64) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated map" as u8*);
      }
      let i: u64 = 0u64;
      while (i < pairs) {
        this.skipValueDepth(depth + 1);
        this.skipValueDepth(depth + 1);
        i += 1u64;
      }
      return;
    }
    if (major == 6) {
      let _tag = this.readArg(6);
      this.skipValueDepth(depth + 1);
      return;
    }
    // major == 7: simple values and IEEE-754 floats
    let ai = ib & 31;
    let rem = this.len - this.pos;
    if (ai < 24) {
      this.pos += 1;
      return;
    }
    if (ai == 24) {
      if (rem < 2) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated simple value" as u8*);
      }
      this.pos += 2;
      return;
    }
    if (ai == 25) {
      if (rem < 3) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated float16" as u8*);
      }
      this.pos += 3;
      return;
    }
    if (ai == 26) {
      if (rem < 5) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated float32" as u8*);
      }
      this.pos += 5;
      return;
    }
    if (ai == 27) {
      if (rem < 9) {
        throw cborErr(ErrorKind.UnexpectedEof, this.pos, "cbor: truncated float64" as u8*);
      }
      this.pos += 9;
      return;
    }
    throw cborErr(ErrorKind.InvalidInput, this.pos, "cbor: invalid simple/break byte" as u8*);
  }

  skipValue(): void throws Error {
    let savedPos = this.pos;
    this.skipValueDepth(0) catch (e) {
      this.pos = savedPos;
      throw e;
    };
  }
}
