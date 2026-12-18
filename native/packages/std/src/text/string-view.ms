// SPDX-License-Identifier: AGPL-3.0-or-later
// UTF-8 byte-slice string view (`StringView`): borrowed, not NUL-terminated, never owns its bytes.
// Stage0-safe (no generics): parsing (`str/parse`) and UTF-8 validation (`str/utf8`) live in sibling modules.
import { allocUninit } from "@modelscript/std/mem/arena";
import { bytesEqual, bytesSliceEqual, compareBytes, copyBytes, cStringLength, findByte } from "@modelscript/std/mem/bytes";

function isAsciiWhitespace(c: u8): bool {
  return c == 32u8 || c == 9u8 || c == 10u8 || c == 13u8;
}

export struct StringView {
  data: u8*;
  len: isize;

  new(ptr: usize, len: isize): StringView {
    this.data = ptr as u8*;
    this.len = len;
  }

  fromBytes(data: u8*, len: isize): StringView {
    return StringView.new(data as usize, len);
  }

  fromCString(cstrPtr: usize): StringView {
    return StringView.new(cstrPtr, cStringLength(cstrPtr) as isize);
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
    while (i < this.len) {
      h = h ^ (this.data[i] as u64);
      h = h * prime;
      i += 1;
    }
    return h;
  }

  equals(other: StringView): bool {
    let aLen = this.len if this.len > 0 else 0;
    let bLen = other.len if other.len > 0 else 0;
    return bytesSliceEqual(this.data as usize, aLen as usize, other.data as usize, bLen as usize);
  }

  // Lexicographic byte order: negative, zero or positive.
  compare(other: StringView): i32 {
    let aLen = this.len if this.len > 0 else 0;
    let bLen = other.len if other.len > 0 else 0;
    return compareBytes(this.data as usize, aLen as usize, other.data as usize, bLen as usize);
  }

  // Concatenates `this` and `other` into a newly allocated immutable byte slice.
  add(other: StringView): StringView {
    let aLen = this.len if this.len > 0 else 0;
    let bLen = other.len if other.len > 0 else 0;
    let total = aLen + bLen;
    if (total < aLen || total <= 0) return StringView.new(0, 0);
    let dst = allocUninit(total as usize);
    if (aLen > 0) copyBytes(dst, this.data as usize, aLen as usize);
    if (bLen > 0) copyBytes(dst + (aLen as usize), other.data as usize, bLen as usize);
    return StringView.new(dst, total);
  }

  startsWith(prefix: StringView): bool {
    let aLen = this.len if this.len > 0 else 0;
    let pLen = prefix.len if prefix.len > 0 else 0;
    if (pLen > aLen) return false;
    return bytesEqual(this.data as usize, prefix.data as usize, pLen as usize);
  }

  endsWith(suffix: StringView): bool {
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
  find(needle: StringView): isize {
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

  contains(needle: StringView): bool {
    return this.find(needle) >= 0;
  }

  // Clamped sub-view `[start, end)`.
  slice(start: isize, end: isize): StringView {
    let n = this.len if this.len > 0 else 0;
    let lo = start;
    let hi = end;
    if (lo < 0) lo = 0;
    if (lo > n) lo = n;
    if (hi > n) hi = n;
    if (hi < lo) hi = lo;
    return StringView.new((this.data as usize) + (lo as usize), hi - lo);
  }

  // Strips ASCII whitespace (space, \t, \n, \r) from the start.
  trimStart(): StringView {
    let lo: isize = 0;
    let hi = this.len if this.len > 0 else 0;
    while (lo < hi && isAsciiWhitespace(this.data[lo])) lo += 1;
    return this.slice(lo, hi);
  }

  // Strips ASCII whitespace (space, \t, \n, \r) from the end.
  trimEnd(): StringView {
    let hi = this.len if this.len > 0 else 0;
    while (hi > 0 && isAsciiWhitespace(this.data[hi - 1])) hi -= 1;
    return this.slice(0, hi);
  }

  // Strips ASCII whitespace (space, \t, \n, \r) from both ends.
  trim(): StringView {
    return this.trimStart().trimEnd();
  }

  // Replaces every non-overlapping occurrence of `needle` with `replacement`.
  // Zero scratch-arena usage; returns `this` unchanged if `needle` is empty or absent.
  replace(needle: StringView, replacement: StringView): StringView {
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
    if (total <= 0) return StringView.new(0, 0);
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
        (dst as u8*)[outPos] = this.data[pos];
        outPos += 1;
        pos += 1;
      }
    }
    return StringView.new(dst, total);
  }

  // Returns an ASCII-lowercased immutable copy (or `this` if no uppercase ASCII bytes exist).
  toLowerCase(): StringView {
    let aLen = this.len if this.len > 0 else 0;
    let hasUpper = false;
    for (let i: isize = 0; i < aLen; i += 1) {
      let c = this.data[i] as i32;
      if (c >= 65 && c <= 90) {
        hasUpper = true;
        break;
      }
    }
    if (!hasUpper) return this;
    let dst = allocUninit(aLen as usize);
    for (let i: isize = 0; i < aLen; i += 1) {
      let c = this.data[i] as i32;
      if (c >= 65 && c <= 90) c += 32;
      (dst as u8*)[i] = c as u8;
    }
    return StringView.new(dst, aLen);
  }

  // Returns an ASCII-uppercased immutable copy (or `this` if no lowercase ASCII bytes exist).
  toUpperCase(): StringView {
    let aLen = this.len if this.len > 0 else 0;
    let hasLower = false;
    for (let i: isize = 0; i < aLen; i += 1) {
      let c = this.data[i] as i32;
      if (c >= 97 && c <= 122) {
        hasLower = true;
        break;
      }
    }
    if (!hasLower) return this;
    let dst = allocUninit(aLen as usize);
    for (let i: isize = 0; i < aLen; i += 1) {
      let c = this.data[i] as i32;
      if (c >= 97 && c <= 122) c -= 32;
      (dst as u8*)[i] = c as u8;
    }
    return StringView.new(dst, aLen);
  }

  toString(): StringView {
    return this;
  }
}
