// SPDX-License-Identifier: AGPL-3.0-or-later
// Inline-storage growable vector (`SmallVec<T>`).
// Stores up to 8 elements inline with zero arena/heap allocation, spilling to an arena-backed
// growable buffer only when `len > 8` or `reserve` exceeds the inline capacity.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { growCapacity } from "@modelscript/std/core/num";
import { panic } from "@modelscript/std/core/panic";

export const SMALL_VEC_INLINE_CAP: isize = 8;

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

export class SmallVec<T> {
  inlineData: T[8];
  spillData: T*;
  spillCap: isize;
  count: isize;

  constructor() {
    this.spillData = 0 as T*;
    this.spillCap = 0;
    this.count = 0;
  }

  len(): isize {
    return this.count;
  }

  isEmpty(): bool {
    return this.count == 0;
  }

  isSpilled(): bool {
    return (this.spillData as usize) != 0;
  }

  capacity(): isize {
    if (this.isSpilled()) return this.spillCap;
    return SMALL_VEC_INLINE_CAP;
  }

  reserve(extra: isize): void {
    if (extra <= 0) return;
    let needed = this.count + extra;
    if (needed <= this.capacity()) return;
    let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    if (!this.isSpilled()) {
      let newCap = growCapacity(SMALL_VEC_INLINE_CAP as usize, needed as usize, 16) as isize;
      unsafe {
        let next = alloc(newCap * esz) as T*;
        for (let i: isize = 0; i < this.count; i += 1) {
          next[i] = this.inlineData[i];
        }
        this.spillData = next;
      }
      this.spillCap = newCap;
      return;
    }
    let newCap = growCapacity(this.spillCap as usize, needed as usize, 16) as isize;
    let next: T* = 0 as T*;
    unsafe {
      next = alloc(newCap * esz) as T*;
    }
    copyBytes(next as usize, this.spillData as usize, (this.count * esz) as usize);
    this.spillData = next;
    this.spillCap = newCap;
  }

  push(val: T): void {
    if (this.count >= this.capacity()) {
      this.reserve(1);
    }
    if (this.isSpilled()) {
      unsafe {
        this.spillData[this.count] = val;
      }
    } else {
      this.inlineData[this.count] = val;
    }
    this.count += 1;
  }

  pop(): T? {
    if (this.count == 0) return null;
    this.count -= 1;
    if (this.isSpilled()) {
      unsafe {
        return this.spillData[this.count];
      }
    }
    return this.inlineData[this.count];
  }

  get(idx: isize): T {
    require idx >= 0 && idx < this.count;
    if (idx < 0 || idx >= this.count) {
      panic("SmallVec.get: index out of bounds" as u8*);
    }
    if (this.isSpilled()) {
      unsafe {
        return this.spillData[idx];
      }
    }
    return this.inlineData[idx];
  }

  set(idx: isize, val: T): void {
    require idx >= 0 && idx < this.count;
    if (idx < 0 || idx >= this.count) {
      panic("SmallVec.set: index out of bounds" as u8*);
    }
    if (this.isSpilled()) {
      unsafe {
        this.spillData[idx] = val;
      }
    } else {
      this.inlineData[idx] = val;
    }
  }

  at(idx: isize): T? {
    if (idx < 0 || idx >= this.count) return null;
    if (this.isSpilled()) {
      unsafe {
        return this.spillData[idx];
      }
    }
    return this.inlineData[idx];
  }

  last(): T? {
    return this.at(this.count - 1);
  }

  clear(): void {
    this.count = 0;
  }
}
