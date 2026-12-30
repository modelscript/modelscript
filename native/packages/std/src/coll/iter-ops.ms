// SPDX-License-Identifier: AGPL-3.0-or-later
// Monomorphized lazy iterator adapters and terminal sinks (`@modelscript/std/coll/iter-ops`).
import { Iterator } from "@modelscript/std/core/iter";
import { Vector } from "./vector";

export struct EnumerateItem<T> {
  index: isize;
  value: T;
}

export struct ZipItem<A, B> {
  first: A;
  second: B;
}

export class MapIter<It, T, U> implements Iterator<U> {
  src: It;
  fn: (T) => U;

  constructor(src: It, fn: (T) => U) {
    this.src = src;
    this.fn = fn;
  }

  next(): U? {
    let item = this.src.next();
    if (item == null) return null;
    return this.fn(item);
  }
}

export class FilterIter<It, T> implements Iterator<T> {
  src: It;
  pred: (T) => bool;

  constructor(src: It, pred: (T) => bool) {
    this.src = src;
    this.pred = pred;
  }

  next(): T? {
    while (true) {
      let item = this.src.next();
      if (item == null) return null;
      if (this.pred(item)) return item;
    }
  }
}

export class TakeIter<It, T> implements Iterator<T> {
  src: It;
  remaining: isize;

  constructor(src: It, count: isize) {
    this.src = src;
    this.remaining = count if count > 0 else 0;
  }

  next(): T? {
    if (this.remaining <= 0) return null;
    let item = this.src.next();
    if (item == null) {
      this.remaining = 0;
      return null;
    }
    this.remaining -= 1;
    return item;
  }
}

export class SkipIter<It, T> implements Iterator<T> {
  src: It;
  remaining: isize;

  constructor(src: It, count: isize) {
    this.src = src;
    this.remaining = count if count > 0 else 0;
  }

  next(): T? {
    while (this.remaining > 0) {
      let skipped = this.src.next();
      if (skipped == null) {
        this.remaining = 0;
        return null;
      }
      this.remaining -= 1;
    }
    return this.src.next();
  }
}

export class EnumerateIter<It, T> implements Iterator<EnumerateItem<T>> {
  src: It;
  idx: isize;

  constructor(src: It) {
    this.src = src;
    this.idx = 0;
  }

  next(): EnumerateItem<T>? {
    let item = this.src.next();
    if (item == null) return null;
    let i = this.idx;
    this.idx = i + 1;
    return EnumerateItem<T> { index: i, value: item };
  }
}

export class ZipIter<ItA, ItB, A, B> implements Iterator<ZipItem<A, B>> {
  left: ItA;
  right: ItB;

  constructor(left: ItA, right: ItB) {
    this.left = left;
    this.right = right;
  }

  next(): ZipItem<A, B>? {
    let a = this.left.next();
    if (a == null) return null;
    let b = this.right.next();
    if (b == null) return null;
    return ZipItem<A, B> { first: a, second: b };
  }
}

export function foldIter<It, T, U>(it: It, init: U, f: (U, T) => U): U rethrows {
  let acc: U = init;
  while (true) {
    let item = it.next();
    if (item == null) break;
    acc = f(acc, item);
  }
  return acc;
}

export function countIter<It>(it: It): isize {
  let n: isize = 0;
  while (true) {
    let item = it.next();
    if (item == null) break;
    n += 1;
  }
  return n;
}

export function anyIter<It, T>(it: It, pred: (T) => bool): bool rethrows {
  while (true) {
    let item = it.next();
    if (item == null) return false;
    if (pred(item)) return true;
  }
}

export function allIter<It, T>(it: It, pred: (T) => bool): bool rethrows {
  while (true) {
    let item = it.next();
    if (item == null) return true;
    if (!pred(item)) return false;
  }
}

export function findIter<It, T>(it: It, pred: (T) => bool): T? rethrows {
  while (true) {
    let item = it.next();
    if (item == null) return null;
    if (pred(item)) return item;
  }
}

export function collectVector<It, T>(it: It): Vector<T> {
  let out = new Vector<T>(8);
  while (true) {
    let item = it.next();
    if (item == null) break;
    out.push(item);
  }
  return out;
}

// Value-struct iterator wrapper with terminal sinks (non-recursive so eager
// monomorphization never explodes). Pair with `filterIter` / `mapIter` /
// `takeIter` / `skipIter` / `enumerateIter` combinators below.
export struct Iter<It, T> {
  src: It;

  next(): T? {
    return this.src.next();
  }

  filter(pred: (T) => bool): FilterIter<It, T> {
    return new FilterIter<It, T>(this.src, pred);
  }

  take(count: isize): TakeIter<It, T> {
    return new TakeIter<It, T>(this.src, count);
  }

  skip(count: isize): SkipIter<It, T> {
    return new SkipIter<It, T>(this.src, count);
  }

  enumerate(): EnumerateIter<It, T> {
    return new EnumerateIter<It, T>(this.src);
  }

  count(): isize {
    return countIter<It>(this.src);
  }

  any(pred: (T) => bool): bool rethrows {
    return anyIter<It, T>(this.src, pred);
  }

  all(pred: (T) => bool): bool rethrows {
    return allIter<It, T>(this.src, pred);
  }

  find(pred: (T) => bool): T? rethrows {
    return findIter<It, T>(this.src, pred);
  }

  collect(): Vector<T> {
    return collectVector<It, T>(this.src);
  }
}

export function iterOf<It, T>(src: It): Iter<It, T> {
  return Iter<It, T> { src: src };
}

export function filterIter<It, T>(it: Iter<It, T>, pred: (T) => bool): Iter<FilterIter<It, T>, T> {
  return Iter<FilterIter<It, T>, T> { src: new FilterIter<It, T>(it.src, pred) };
}

export function takeIter<It, T>(it: Iter<It, T>, count: isize): Iter<TakeIter<It, T>, T> {
  return Iter<TakeIter<It, T>, T> { src: new TakeIter<It, T>(it.src, count) };
}

export function skipIter<It, T>(it: Iter<It, T>, count: isize): Iter<SkipIter<It, T>, T> {
  return Iter<SkipIter<It, T>, T> { src: new SkipIter<It, T>(it.src, count) };
}

export function enumerateIter<It, T>(it: Iter<It, T>): Iter<EnumerateIter<It, T>, EnumerateItem<T>> {
  return Iter<EnumerateIter<It, T>, EnumerateItem<T>> { src: new EnumerateIter<It, T>(it.src) };
}

export function mapIter<It, T, U>(it: Iter<It, T>, fn: (T) => U): Iter<MapIter<It, T, U>, U> {
  return Iter<MapIter<It, T, U>, U> { src: new MapIter<It, T, U>(it.src, fn) };
}
