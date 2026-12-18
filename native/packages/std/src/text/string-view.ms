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
    return bytesSliceEqual(this.data as usize, this.len, other.data as usize, other.len);
  }

  // Lexicographic byte order: negative, zero or positive.
  compare(other: StringView): i32 {
    return compareBytes(this.data as usize, this.len, other.data as usize, other.len);
  }

  // Concatenates `this` and `other` into a newly allocated immutable byte slice.
  add(other: StringView): StringView {
    let total = this.len + other.len;
    if (total <= 0) return StringView.new(0, 0);
    let dst = allocUninit(total as usize);
    if (this.len > 0) copyBytes(dst, this.data as usize, this.len);
    if (other.len > 0) copyBytes(dst + (this.len as usize), other.data as usize, other.len);
    return StringView.new(dst, total);
  }

  startsWith(prefix: StringView): bool {
    if (prefix.len > this.len) return false;
    return bytesEqual(this.data as usize, prefix.data as usize, prefix.len);
  }

  endsWith(suffix: StringView): bool {
    if (suffix.len > this.len) return false;
    return bytesEqual((this.data as usize) + ((this.len - suffix.len) as usize), suffix.data as usize, suffix.len);
  }

  // Index of the first occurrence of `byte`, or -1.
  indexOf(byte: u8): isize {
    if (this.len <= 0) return -1;
    return findByte(this.data as usize, this.len, byte);
  }

  // Index of the first occurrence of `needle`, or -1 (an empty needle matches at 0).
  find(needle: StringView): isize {
    if (needle.len == 0) return 0;
    if (needle.len > this.len) return -1;
    let last = this.len - needle.len;
    for (let i: isize = 0; i <= last; i += 1) {
      if (bytesEqual((this.data as usize) + (i as usize), needle.data as usize, needle.len)) return i;
    }
    return -1;
  }

  contains(needle: StringView): bool {
    return this.find(needle) >= 0;
  }

  // Clamped sub-view `[start, end)`.
  slice(start: isize, end: isize): StringView {
    let lo = start;
    let hi = end;
    if (lo < 0) lo = 0;
    if (hi > this.len) hi = this.len;
    if (hi < lo) hi = lo;
    return StringView.new((this.data as usize) + (lo as usize), hi - lo);
  }

  // Strips ASCII whitespace (space, \t, \n, \r) from both ends.
  trim(): StringView {
    let lo: isize = 0;
    let hi = this.len;
    while (lo < hi && isAsciiWhitespace(this.data[lo])) lo += 1;
    while (hi > lo && isAsciiWhitespace(this.data[hi - 1])) hi -= 1;
    return this.slice(lo, hi);
  }
}
