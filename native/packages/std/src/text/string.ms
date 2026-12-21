// SPDX-License-Identifier: AGPL-3.0-or-later
// Immutable UTF-8 byte-slice string (`String`): borrowed or arena-backed, not NUL-terminated.
// Stage0-safe (no generics): parsing (`text/parse`) lives in a sibling module.
import { allocUninit } from "@modelscript/std/mem/arena";
import { bytesEqual, bytesSliceEqual, compareBytes, copyBytes, cStringLength, findByte } from "@modelscript/std/mem/bytes";

function isAsciiWhitespace(c: u8): bool {
  return c == 32u8 || c == 9u8 || c == 10u8 || c == 13u8;
}

function isUtf8Cont(b: i32): bool {
  return (b & 0xC0) == 0x80;
}

// Strict RFC 3629 UTF-8 decoder at byte offset `byteOff`.
// Rejects overlong encodings, UTF-16 surrogates (0xD800..0xDFFF), codepoints > 0x10FFFF,
// invalid lead/continuation bytes, and truncated sequences. Returns -1 on invalid/OOB.
export function utf8DecodeAt(bytes: u8*, len: isize, byteOff: isize): i32 {
  if ((bytes as usize) == 0 || len <= 0 || byteOff < 0 || byteOff >= len) return -1;
  unsafe {
    let b0 = bytes[byteOff] as i32;
    if (b0 < 0x80) return b0;
    if (b0 >= 0xC2 && b0 <= 0xDF) {
      if (byteOff + 2 > len) return -1;
      let b1 = bytes[byteOff + 1] as i32;
      if (!isUtf8Cont(b1)) return -1;
      return ((b0 & 0x1F) << 6) | (b1 & 0x3F);
    }
    if (b0 >= 0xE0 && b0 <= 0xEF) {
      if (byteOff + 3 > len) return -1;
      let b1 = bytes[byteOff + 1] as i32;
      let b2 = bytes[byteOff + 2] as i32;
      if (!isUtf8Cont(b1) || !isUtf8Cont(b2)) return -1;
      if (b0 == 0xE0 && b1 < 0xA0) return -1;
      if (b0 == 0xED && b1 > 0x9F) return -1;
      return ((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F);
    }
    if (b0 >= 0xF0 && b0 <= 0xF4) {
      if (byteOff + 4 > len) return -1;
      let b1 = bytes[byteOff + 1] as i32;
      let b2 = bytes[byteOff + 2] as i32;
      let b3 = bytes[byteOff + 3] as i32;
      if (!isUtf8Cont(b1) || !isUtf8Cont(b2) || !isUtf8Cont(b3)) return -1;
      if (b0 == 0xF0 && b1 < 0x90) return -1;
      if (b0 == 0xF4 && b1 > 0x8F) return -1;
      return ((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F);
    }
  }
  return -1;
}

// Returns 1..4 for a valid RFC 3629 sequence at `byteOff`, 1 for an invalid byte/sequence, or 0 at EOF/OOB.
export function utf8SeqLen(bytes: u8*, len: isize, byteOff: isize): isize {
  if ((bytes as usize) == 0 || len <= 0 || byteOff < 0 || byteOff >= len) return 0;
  let cp = utf8DecodeAt(bytes, len, byteOff);
  if (cp < 0) return 1;
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

// Validates that `bytes[0..len)` is strictly valid RFC 3629 UTF-8.
export function isValidUtf8Bytes(bytes: u8*, len: isize): bool {
  if (len < 0) return false;
  if (len == 0) return true;
  if ((bytes as usize) == 0) return false;
  let off: isize = 0;
  while (off < len) {
    let cp = utf8DecodeAt(bytes, len, off);
    if (cp < 0) return false;
    if (cp < 0x80) {
      off += 1;
    } else if (cp < 0x800) {
      off += 2;
    } else if (cp < 0x10000) {
      off += 3;
    } else {
      off += 4;
    }
  }
  return true;
}

// Counts valid UTF-8 code points; each invalid byte counts as 1 replacement step.
export function utf8CharCount(bytes: u8*, len: isize): isize {
  if ((bytes as usize) == 0 || len <= 0) return 0;
  let off: isize = 0;
  let count: isize = 0;
  while (off < len) {
    off += utf8SeqLen(bytes, len, off);
    count += 1;
  }
  return count;
}

// Returns the byte offset of the `charIdx`-th UTF-8 character (clamped to `[0, len]`).
export function utf8ByteOffsetOfChar(bytes: u8*, len: isize, charIdx: isize): isize {
  if ((bytes as usize) == 0 || len <= 0 || charIdx <= 0) return 0;
  let off: isize = 0;
  let idx: isize = 0;
  while (off < len && idx < charIdx) {
    off += utf8SeqLen(bytes, len, off);
    idx += 1;
  }
  return off;
}

// Encodes scalar value `cp` into `out[0..4)`. Returns byte count 1..4, or 0 if invalid/null.
export function utf8EncodeChar(cp: i32, out: u8*): isize {
  if ((out as usize) == 0 || cp < 0 || cp > 0x10FFFF) return 0;
  if (cp >= 0xD800 && cp <= 0xDFFF) return 0;
  unsafe {
    if (cp < 0x80) {
      out[0] = cp as u8;
      return 1;
    }
    if (cp < 0x800) {
      out[0] = (0xC0 | (cp >> 6)) as u8;
      out[1] = (0x80 | (cp & 0x3F)) as u8;
      return 2;
    }
    if (cp < 0x10000) {
      out[0] = (0xE0 | (cp >> 12)) as u8;
      out[1] = (0x80 | ((cp >> 6) & 0x3F)) as u8;
      out[2] = (0x80 | (cp & 0x3F)) as u8;
      return 3;
    }
    out[0] = (0xF0 | (cp >> 18)) as u8;
    out[1] = (0x80 | ((cp >> 12) & 0x3F)) as u8;
    out[2] = (0x80 | ((cp >> 6) & 0x3F)) as u8;
    out[3] = (0x80 | (cp & 0x3F)) as u8;
    return 4;
  }
}

// Zero-GC iterator yielding UTF-8 Unicode scalar values (`i32`), or -1 for each invalid byte.
export class Utf8CharIter {
  data: u8*;
  len: isize;
  pos: isize;

  constructor(bytes: u8*, len: isize) {
    this.data = bytes;
    this.len = len if len > 0 else 0;
    this.pos = 0;
  }

  hasNext(): bool {
    return (this.data as usize) != 0 && this.pos < this.len;
  }

  next(): i32 {
    if (!this.hasNext()) return -1;
    let cp = utf8DecodeAt(this.data, this.len, this.pos);
    let step = utf8SeqLen(this.data, this.len, this.pos);
    this.pos += step if step > 0 else 1;
    return cp;
  }
}

export struct String {
  data: u8*;
  len: isize;

  new(ptr: usize, len: isize): String {
    unsafe {
      return String { data: ptr as u8*, len: len };
    }
  }

  fromBytes(data: u8*, len: isize): String {
    return String.new(data as usize, len);
  }

  fromCString(cstrPtr: usize): String {
    return String.new(cstrPtr, cStringLength(cstrPtr) as isize);
  }

  isValid(): bool {
    return (this.data as usize) != 0 && this.len >= 0;
  }

  isEmpty(): bool {
    return this.len <= 0;
  }

  // FNV-1a 64-bit hash of the viewed bytes (satisfies the `HashMap` / `HashSet` key contract).
  hash(): u64 {
    let h: u64 = 14695981039346656037 as u64;
    let prime: u64 = 1099511628211 as u64;
    let i: isize = 0;
    unsafe {
      while (i < this.len) {
        h = h ^ (this.data[i] as u64);
        h = h * prime;
        i += 1;
      }
    }
    return h;
  }

  equals(other: String): bool {
    let aLen = this.len if this.len > 0 else 0;
    let bLen = other.len if other.len > 0 else 0;
    return bytesSliceEqual(this.data as usize, aLen as usize, other.data as usize, bLen as usize);
  }

  // Lexicographic byte order: negative, zero or positive.
  compare(other: String): i32 {
    let aLen = this.len if this.len > 0 else 0;
    let bLen = other.len if other.len > 0 else 0;
    return compareBytes(this.data as usize, aLen as usize, other.data as usize, bLen as usize);
  }

  // Concatenates `this` and `other` into a newly allocated immutable byte slice.
  add(other: String): String {
    let aLen = this.len if this.len > 0 else 0;
    let bLen = other.len if other.len > 0 else 0;
    let total = aLen + bLen;
    if (total < aLen || total <= 0) return String.new(0, 0);
    let dst = allocUninit(total as usize);
    if (aLen > 0) copyBytes(dst, this.data as usize, aLen as usize);
    if (bLen > 0) copyBytes(dst + (aLen as usize), other.data as usize, bLen as usize);
    return String.new(dst, total);
  }

  startsWith(prefix: String): bool {
    let aLen = this.len if this.len > 0 else 0;
    let pLen = prefix.len if prefix.len > 0 else 0;
    if (pLen > aLen) return false;
    return bytesEqual(this.data as usize, prefix.data as usize, pLen as usize);
  }

  endsWith(suffix: String): bool {
    let aLen = this.len if this.len > 0 else 0;
    let sLen = suffix.len if suffix.len > 0 else 0;
    if (sLen > aLen) return false;
    return bytesEqual((this.data as usize) + ((aLen - sLen) as usize), suffix.data as usize, sLen as usize);
  }

  // Index of the first occurrence of `byte`, or -1.
  indexOf(byte: u8): isize {
    if (this.len <= 0) return -1;
    return findByte(this.data as usize, this.len as usize, byte);
  }

  // Index of the first occurrence of `needle`, or -1 (an empty needle matches at 0).
  find(needle: String): isize {
    let aLen = this.len if this.len > 0 else 0;
    let nLen = needle.len if needle.len > 0 else 0;
    if (nLen == 0) return 0;
    if (nLen > aLen) return -1;
    let last = aLen - nLen;
    for (let i: isize = 0; i <= last; i += 1) {
      if (bytesEqual((this.data as usize) + (i as usize), needle.data as usize, nLen as usize)) return i;
    }
    return -1;
  }

  contains(needle: String): bool {
    return this.find(needle) >= 0;
  }

  // Clamped sub-view `[start, end)`.
  slice(start: isize, end: isize): String {
    let n = this.len if this.len > 0 else 0;
    let lo = start;
    let hi = end;
    if (lo < 0) lo = 0;
    if (lo > n) lo = n;
    if (hi > n) hi = n;
    if (hi < lo) hi = lo;
    return String.new((this.data as usize) + (lo as usize), hi - lo);
  }

  // Strips ASCII whitespace (space, \t, \n, \r) from the start.
  trimStart(): String {
    let lo: isize = 0;
    let hi = this.len if this.len > 0 else 0;
    unsafe {
      while (lo < hi && isAsciiWhitespace(this.data[lo])) lo += 1;
    }
    return this.slice(lo, hi);
  }

  // Strips ASCII whitespace (space, \t, \n, \r) from the end.
  trimEnd(): String {
    let hi = this.len if this.len > 0 else 0;
    unsafe {
      while (hi > 0 && isAsciiWhitespace(this.data[hi - 1])) hi -= 1;
    }
    return this.slice(0, hi);
  }

  // Strips ASCII whitespace (space, \t, \n, \r) from both ends.
  trim(): String {
    return this.trimStart().trimEnd();
  }

  // Replaces every non-overlapping occurrence of `needle` with `replacement`.
  // Zero scratch-arena usage; returns `this` unchanged if `needle` is empty or absent.
  replace(needle: String, replacement: String): String {
    let aLen = this.len if this.len > 0 else 0;
    let nLen = needle.len if needle.len > 0 else 0;
    let rLen = replacement.len if replacement.len > 0 else 0;
    if (nLen <= 0 || nLen > aLen) return this;
    let count: isize = 0;
    let i: isize = 0;
    while (i <= aLen - nLen) {
      if (bytesEqual((this.data as usize) + (i as usize), needle.data as usize, nLen as usize)) {
        count += 1;
        i += nLen;
      } else {
        i += 1;
      }
    }
    if (count == 0) return this;
    let total = aLen + count * (rLen - nLen);
    if (total <= 0) return String.new(0, 0);
    let dst = allocUninit(total as usize);
    let outPos: isize = 0;
    let pos: isize = 0;
    while (pos < aLen) {
      if (pos <= aLen - nLen && bytesEqual((this.data as usize) + (pos as usize), needle.data as usize, nLen as usize)) {
        if (rLen > 0) {
          copyBytes(dst + (outPos as usize), replacement.data as usize, rLen as usize);
          outPos += rLen;
        }
        pos += nLen;
      } else {
        unsafe {
          (dst as u8*)[outPos] = this.data[pos];
        }
        outPos += 1;
        pos += 1;
      }
    }
    return String.new(dst, total);
  }

  // Returns an ASCII-lowercased immutable copy (or `this` if no uppercase ASCII bytes exist).
  toLowerCase(): String {
    let aLen = this.len if this.len > 0 else 0;
    let hasUpper = false;
    unsafe {
      for (let i: isize = 0; i < aLen; i += 1) {
        let c = this.data[i] as i32;
        if (c >= 65 && c <= 90) {
          hasUpper = true;
          break;
        }
      }
    }
    if (!hasUpper) return this;
    let dst = allocUninit(aLen as usize);
    unsafe {
      for (let i: isize = 0; i < aLen; i += 1) {
        let c = this.data[i] as i32;
        if (c >= 65 && c <= 90) c += 32;
        (dst as u8*)[i] = c as u8;
      }
    }
    return String.new(dst, aLen);
  }

  // Returns an ASCII-uppercased immutable copy (or `this` if no lowercase ASCII bytes exist).
  toUpperCase(): String {
    let aLen = this.len if this.len > 0 else 0;
    let hasLower = false;
    unsafe {
      for (let i: isize = 0; i < aLen; i += 1) {
        let c = this.data[i] as i32;
        if (c >= 97 && c <= 122) {
          hasLower = true;
          break;
        }
      }
    }
    if (!hasLower) return this;
    let dst = allocUninit(aLen as usize);
    unsafe {
      for (let i: isize = 0; i < aLen; i += 1) {
        let c = this.data[i] as i32;
        if (c >= 97 && c <= 122) c -= 32;
        (dst as u8*)[i] = c as u8;
      }
    }
    return String.new(dst, aLen);
  }

  // UTF-8 character APIs (RFC 3629 strict).
  isValidUtf8(): bool {
    return isValidUtf8Bytes(this.data, this.len);
  }

  charCount(): isize {
    return utf8CharCount(this.data, this.len);
  }

  // Returns the Unicode scalar value at character index `charIdx`, or -1 if out of bounds or invalid.
  codePointAt(charIdx: isize): i32 {
    if (charIdx < 0 || this.len <= 0 || (this.data as usize) == 0) return -1;
    let off = utf8ByteOffsetOfChar(this.data, this.len, charIdx);
    if (off >= this.len) return -1;
    return utf8DecodeAt(this.data, this.len, off);
  }

  // Clamped character-indexed sub-view `[startChar, endChar)`.
  sliceChars(startChar: isize, endChar: isize): String {
    let total = this.charCount();
    let lo = startChar;
    let hi = endChar;
    if (lo < 0) lo = 0;
    if (lo > total) lo = total;
    if (hi > total) hi = total;
    if (hi < lo) hi = lo;
    let loByte = utf8ByteOffsetOfChar(this.data, this.len, lo);
    let hiByte = utf8ByteOffsetOfChar(this.data, this.len, hi);
    return this.slice(loByte, hiByte);
  }

  chars(): Utf8CharIter {
    return new Utf8CharIter(this.data, this.len);
  }

  toString(): String {
    return this;
  }
}
