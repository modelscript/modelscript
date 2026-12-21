// SPDX-License-Identifier: AGPL-3.0-or-later
// Wait-free bounded single-producer single-consumer ring buffer (`SpscRing<T>`).
// Power-of-two capacity with inline atomic `head` and `tail` indices separated by cache-line
// padding to reduce false sharing. Zero locks; all operations are `@effects(no_block)`.
import { alloc } from "@modelscript/std/mem/arena";

function nextPow2(n: isize): isize {
  let target = n;
  if (target < 1) target = 1;
  let p: isize = 1;
  while (p < target) {
    if (p >= 0x40000000) return p;
    p = p << 1;
  }
  return p;
}

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

export class SpscRing<T> {
  private data: T*;
  private cap: isize;
  private mask: u32;
  private _padA0: i64;
  private _padA1: i64;
  private _padA2: i64;
  private _padA3: i64;
  private _padA4: i64;
  private _padA5: i64;
  private _padA6: i64;
  private _padA7: i64;
  private tail: i32; // producer write cursor (wrapping u32 arithmetic)
  private _padB0: i64;
  private _padB1: i64;
  private _padB2: i64;
  private _padB3: i64;
  private _padB4: i64;
  private _padB5: i64;
  private _padB6: i64;
  private _padB7: i64;
  private head: i32; // consumer read cursor (wrapping u32 arithmetic)
  private _padC0: i64;
  private _padC1: i64;
  private _padC2: i64;
  private _padC3: i64;
  private _padC4: i64;
  private _padC5: i64;
  private _padC6: i64;
  private _padC7: i64;

  constructor(initCap: isize) {
    let cap = nextPow2(initCap);
    let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    unsafe {
      this.data = alloc(cap * esz) as T*;
    }
    this.cap = cap;
    this.mask = (cap - 1) as u32;
    atomicStore(&this.tail, 0, 0);
    atomicStore(&this.head, 0, 0);
  }

  @effects(no_block)
  capacity(): isize {
    return this.cap;
  }

  @effects(no_block)
  len(): isize {
    let tail = atomicLoad(&this.tail, 0);
    let head = atomicLoad(&this.head, 0);
    return ((tail - head) as u32) as isize;
  }

  @effects(no_block)
  isEmpty(): bool {
    let head = atomicLoad(&this.head, 0);
    let tail = atomicLoad(&this.tail, 0);
    return head == tail;
  }

  @effects(no_block)
  isFull(): bool {
    let tail = atomicLoad(&this.tail, 0);
    let head = atomicLoad(&this.head, 0);
    return ((tail - head) as u32) >= (this.cap as u32);
  }

  @effects(no_block)
  tryPush(val: T): bool {
    let tail = atomicLoad(&this.tail, 0);
    let head = atomicLoad(&this.head, 0);
    if (((tail - head) as u32) >= (this.cap as u32)) return false;
    let slot = ((tail as u32) & this.mask) as isize;
    unsafe {
      this.data[slot] = val;
    }
    atomicStore(&this.tail, tail + 1, 0);
    return true;
  }

  @effects(no_block)
  tryPop(): T? {
    let head = atomicLoad(&this.head, 0);
    let tail = atomicLoad(&this.tail, 0);
    if (head == tail) return null;
    let slot = ((head as u32) & this.mask) as isize;
    let val: T;
    unsafe {
      val = this.data[slot];
    }
    atomicStore(&this.head, head + 1, 0);
    return val;
  }
}
