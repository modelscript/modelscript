// SPDX-License-Identifier: AGPL-3.0-or-later
// Fixed-capacity packed bitset (`BitSet`) backed by 64-bit words (`u64*`).
// All bit queries, mutations, SWAR popcount, word-skipping scans, and bulk bitwise ops are `@effects(no_alloc)`.
import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { zeroBytes } from "@modelscript/std/mem/bytes";

// Statically verified word count needed to pack `numBits` bits into 64-bit words.
export function bitsetWordCount(numBits: isize): isize {
  require numBits >= 0;
  ensure result >= 0;
  if (numBits == 0) return 0;
  return (numBits - 1) / 64 + 1;
}

// Statically verified 64-bit word index containing `bit`.
export function bitsetWordIndex(bit: isize): isize {
  require bit >= 0;
  ensure result >= 0;
  return bit / 64;
}

// Statically verified bit shift within a 64-bit word for `bit`.
export function bitsetBitShift(bit: isize): isize {
  require bit >= 0;
  ensure result >= 0 && result < 64;
  return bit % 64;
}

// SWAR popcount constants for 64-bit words.
const SWAR_M1: u64 = 6148914691236517205 as u64;  // 0x5555555555555555
const SWAR_M2: u64 = 3689348814741910323 as u64;  // 0x3333333333333333
const SWAR_M4: u64 = 1085102592571150095 as u64;  // 0x0f0f0f0f0f0f0f0f
const SWAR_H01: u64 = 72340172838076673 as u64;   // 0x0101010101010101

function popcountU64(v: u64): isize {
  let x = v - ((v >> (1 as u64)) & SWAR_M1);
  x = (x & SWAR_M2) + ((x >> (2 as u64)) & SWAR_M2);
  x = (x + (x >> (4 as u64))) & SWAR_M4;
  return ((x * SWAR_H01) >> (56 as u64)) as isize;
}

function ctzU64(v: u64): isize {
  if (v == (0 as u64)) return 64;
  let n: isize = 0;
  let x = v;
  if ((x & (0xFFFFFFFF as u64)) == (0 as u64)) {
    n += 32;
    x = x >> (32 as u64);
  }
  if ((x & (0xFFFF as u64)) == (0 as u64)) {
    n += 16;
    x = x >> (16 as u64);
  }
  if ((x & (0xFF as u64)) == (0 as u64)) {
    n += 8;
    x = x >> (8 as u64);
  }
  if ((x & (0x0F as u64)) == (0 as u64)) {
    n += 4;
    x = x >> (4 as u64);
  }
  if ((x & (0x03 as u64)) == (0 as u64)) {
    n += 2;
    x = x >> (2 as u64);
  }
  if ((x & (0x01 as u64)) == (0 as u64)) {
    n += 1;
  }
  return n;
}

function initBitSetHeap(b: BitSet, numBits: isize): BitSet {
  let cap: isize = numBits if numBits > 0 else 0;
  let wc: isize = (cap + 63) >> 6;
  let w: u64* = 0 as u64*;
  if (wc > 0) {
    let bytes: usize = (wc * 8) as usize;
    unsafe {
      w = Heap.allocate(bytes) as u64*;
    }
    zeroBytes(w as usize, bytes);
  }
  b.words = w;
  b.wordCount = wc;
  b.bitCapacity = cap;
  b.backingHeap = true;
  return b;
}

export class BitSet implements Closeable {
  words: u64*;
  wordCount: isize;
  bitCapacity: isize;
  backingHeap: bool;

  constructor(numBits: isize) {
    if (numBits == -1) {
      this.words = 0 as u64*;
      this.wordCount = 0;
      this.bitCapacity = 0;
      this.backingHeap = true;
      return;
    }
    let cap: isize = numBits if numBits > 0 else 0;
    let wc: isize = (cap + 63) >> 6;
    if (wc > 0) {
      unsafe {
        this.words = alloc((wc * 8) as usize) as u64*;
      }
    } else {
      this.words = 0 as u64*;
    }
    this.wordCount = wc;
    this.bitCapacity = cap;
    this.backingHeap = false;
  }

  // Construct a bitset whose header and word buffer live on the TLSF `Heap` (0 arena bytes).
  // `destructor()` reclaims the backing buffer and returns it to TLSF free lists.
  static withHeap(numBits: isize): BitSet {
    let cap: isize = numBits if numBits > 0 else 0;
    unsafe {
      return initBitSetHeap(Heap.allocate(sizeof(BitSet)) as BitSet, cap);
    }
  }

  close(): void {
    this.free();
  }

  free(): void {
    if (this.backingHeap && (this.words as usize) != 0) {
      Heap.deallocate(this.words as usize);
      this.words = 0 as u64*;
      this.wordCount = 0;
      this.bitCapacity = 0;
    }
  }

  private maskTail(): void {
    let tail: isize = this.bitCapacity & 63;
    if (tail != 0 && this.wordCount > 0) {
      let mask: u64 = ((1 as u64) << (tail as u64)) - (1 as u64);
      let lastIdx: isize = this.wordCount - 1;
      unsafe {
        this.words[lastIdx] = this.words[lastIdx] & mask;
      }
    }
  }

  test(bit: isize): bool {
    if (bit < 0 || bit >= this.bitCapacity) return false;
    let wi = bit >> 6;
    let mask = (1 as u64) << ((bit & 63) as u64);
    unsafe {
      return (this.words[wi] & mask) != (0 as u64);
    }
  }

  testUnchecked(bit: isize): bool {
    require bit >= 0 && bit < this.bitCapacity;
    let wi = bit >> 6;
    let mask = (1 as u64) << ((bit & 63) as u64);
    unsafe {
      return (this.words[wi] & mask) != (0 as u64);
    }
  }

  set(bit: isize): void {
    if (bit < 0 || bit >= this.bitCapacity) return;
    let wi = bit >> 6;
    let mask = (1 as u64) << ((bit & 63) as u64);
    unsafe {
      this.words[wi] = this.words[wi] | mask;
    }
  }

  setUnchecked(bit: isize): void {
    require bit >= 0 && bit < this.bitCapacity;
    let wi = bit >> 6;
    let mask = (1 as u64) << ((bit & 63) as u64);
    unsafe {
      this.words[wi] = this.words[wi] | mask;
    }
  }

  clear(bit: isize): void {
    if (bit < 0 || bit >= this.bitCapacity) return;
    let wi = bit >> 6;
    let mask = (1 as u64) << ((bit & 63) as u64);
    unsafe {
      this.words[wi] = this.words[wi] & ~mask;
    }
  }

  toggle(bit: isize): void {
    if (bit < 0 || bit >= this.bitCapacity) return;
    let wi = bit >> 6;
    let mask = (1 as u64) << ((bit & 63) as u64);
    unsafe {
      this.words[wi] = this.words[wi] ^ mask;
    }
  }

  clearAll(): void {
    let z: u64 = 0 as u64;
    unsafe {
      for (let i: isize = 0; i < this.wordCount; i += 1) {
        this.words[i] = z;
      }
    }
  }

  setAll(): void {
    if (this.bitCapacity <= 0 || this.wordCount <= 0) return;
    let ones: u64 = ~(0 as u64);
    let last = this.wordCount - 1;
    let tail: isize = this.bitCapacity & 63;
    unsafe {
      for (let i: isize = 0; i < last; i += 1) {
        this.words[i] = ones;
      }
      if (tail == 0) {
        this.words[last] = ones;
      } else {
        this.words[last] = ((1 as u64) << (tail as u64)) - (1 as u64);
      }
    }
  }

  countOnes(): isize {
    ensure result >= 0;
    let total: isize = 0;
    unsafe {
      for (let i: isize = 0; i < this.wordCount; i += 1) {
        let w = this.words[i];
        if (w != (0 as u64)) {
          total += popcountU64(w);
        }
      }
    }
    return total;
  }

  nextSetBit(fromBit: isize): isize {
    if (this.bitCapacity <= 0) return -1;
    let start: isize = fromBit if fromBit > 0 else 0;
    if (start >= this.bitCapacity) return -1;
    let wi = start >> 6;
    let bitOff = start & 63;
    let firstMask: u64 = (~(0 as u64)) << (bitOff as u64);
    unsafe {
      let w: u64 = this.words[wi] & firstMask;
      if (w != (0 as u64)) {
        let bit = (wi << 6) + ctzU64(w);
        return bit if bit < this.bitCapacity else -1;
      }
      wi += 1;
      while (wi < this.wordCount) {
        let cur = this.words[wi];
        if (cur != (0 as u64)) {
          let bit = (wi << 6) + ctzU64(cur);
          return bit if bit < this.bitCapacity else -1;
        }
        wi += 1;
      }
    }
    return -1;
  }

  unionInPlace(other: BitSet): void {
    let n = this.wordCount if this.wordCount < other.wordCount else other.wordCount;
    unsafe {
      for (let i: isize = 0; i < n; i += 1) {
        this.words[i] = this.words[i] | other.words[i];
      }
    }
    this.maskTail();
  }

  intersectInPlace(other: BitSet): void {
    let n = this.wordCount if this.wordCount < other.wordCount else other.wordCount;
    let z: u64 = 0 as u64;
    unsafe {
      for (let i: isize = 0; i < n; i += 1) {
        this.words[i] = this.words[i] & other.words[i];
      }
      for (let i: isize = n; i < this.wordCount; i += 1) {
        this.words[i] = z;
      }
    }
  }

  differenceInPlace(other: BitSet): void {
    let n = this.wordCount if this.wordCount < other.wordCount else other.wordCount;
    unsafe {
      for (let i: isize = 0; i < n; i += 1) {
        this.words[i] = this.words[i] & ~other.words[i];
      }
    }
  }

  equals(other: BitSet): bool {
    let n = this.wordCount if this.wordCount < other.wordCount else other.wordCount;
    let z: u64 = 0 as u64;
    unsafe {
      for (let i: isize = 0; i < n; i += 1) {
        if (this.words[i] != other.words[i]) return false;
      }
      for (let i: isize = n; i < this.wordCount; i += 1) {
        if (this.words[i] != z) return false;
      }
      for (let i: isize = n; i < other.wordCount; i += 1) {
        if (other.words[i] != z) return false;
      }
    }
    return true;
  }
}
