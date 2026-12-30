// SPDX-License-Identifier: AGPL-3.0-or-later
// Data-parallel loop, map, and deterministic tree-reduction (`parFor`, `parMap`, `parReduce`).
// Automatically degrades to zero-overhead sequential loops when threading is unavailable.
import { Vector } from "@modelscript/std/coll/vector";
import { Send } from "@modelscript/std/core/ops";
import { alloc } from "@modelscript/std/mem/arena";
import { Atomic } from "./atomic";
import { TaskRunner, spawnTaskRunner } from "./scope";

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

const DEFAULT_PAR_WORKERS: isize = 4;
const MAX_PAR_WORKERS: isize = 32;

function resolveParWorkers(requested: isize, total: isize): isize {
  if (total <= 1) return 1;
  let nw = requested if requested > 0 else DEFAULT_PAR_WORKERS;
  if (nw > MAX_PAR_WORKERS) nw = MAX_PAR_WORKERS;
  if (nw > total) nw = total;
  if (nw < 1) nw = 1;
  return nw;
}

class ParForShared implements Send {
  end: isize;
  chunkSize: isize;
  nextIdx: Atomic<i64>;
  body: (isize) => void;

  constructor(start: isize, end: isize, chunkSize: isize, body: (isize) => void) {
    this.end = end;
    this.chunkSize = chunkSize if chunkSize > 0 else 1;
    this.nextIdx = new Atomic<i64>(start as i64);
    this.body = body;
  }

  runLoop(): void {
    let end = this.end;
    let cs = this.chunkSize;
    while (true) {
      let lo = this.nextIdx.fetchAdd(cs as i64) as isize;
      if (lo >= end) break;
      let hi = lo + cs;
      if (hi > end) hi = end;
      let i = lo;
      while (i < hi) {
        invokeParForBody(this.body, i);
        i += 1;
      }
    }
  }
}

function invokeParForBody(f: (isize) => void, idx: isize): void {
  f(idx);
}

function parForWorkerEntry(arg: usize): void {
  unsafe {
    let shared = arg as ParForShared;
    shared.runLoop();
  }
}

export function parFor(start: isize, end: isize, body: (isize) => void, workers: isize = 0): void {
  if (end <= start) return;
  let total = end - start;
  let nw = resolveParWorkers(workers, total);
  if (nw <= 1) {
    let i = start;
    while (i < end) {
      invokeParForBody(body, i);
      i += 1;
    }
    return;
  }
  let cs = total / (nw * 4);
  if (cs < 1) cs = 1;
  let shared = new ParForShared(start, end, cs, body);
  let tids = new Vector<i32>(nw);
  let w: isize = 1;
  while (w < nw) {
    let tid = threadSpawn(parForWorkerEntry, 0, shared as usize);
    if (tid > 0) tids.push(tid);
    w += 1;
  }
  // Calling thread participates in draining chunks (also guarantees completion if threadSpawn fails).
  shared.runLoop();
  let j: isize = 0;
  while (j < tids.len) {
    let _ = threadJoin(tids.getUnchecked(j));
    j += 1;
  }
}

class ParReduceTask<T> extends TaskRunner implements Send {
  lo: isize;
  hi: isize;
  identity: T;
  mapFn: (isize) => T;
  combine: (T, T) => T;
  outPtr: T*;

  constructor(lo: isize, hi: isize, identity: T, mapFn: (isize) => T, combine: (T, T) => T, outPtr: T*) {
    this.lo = lo;
    this.hi = hi;
    this.identity = identity;
    this.mapFn = mapFn;
    this.combine = combine;
    this.outPtr = outPtr;
  }

  override run(): void {
    let acc = this.identity;
    let i = this.lo;
    while (i < this.hi) {
      let item = invokeParMapFn<T>(this.mapFn, i);
      acc = invokeParCombine<T>(this.combine, acc, item);
      i += 1;
    }
    unsafe {
      this.outPtr[0] = acc;
    }
  }
}

function invokeParMapFn<T>(f: (isize) => T, idx: isize): T {
  return f(idx);
}

function invokeParCombine<T>(f: (T, T) => T, a: T, b: T): T {
  return f(a, b);
}

class ParRunnable implements Send {
  fn: () => void;

  constructor(fn: () => void) {
    this.fn = fn;
  }
}

function invokeParRunnable(f: () => void): void {
  f();
}

function parRunnableEntry(arg: usize): void {
  unsafe {
    let r = arg as ParRunnable;
    invokeParRunnable(r.fn);
  }
}

export function parReduce<T>(
  start: isize,
  end: isize,
  identity: T,
  mapFn: (isize) => T,
  combine: (T, T) => T,
  workers: isize = 0,
): T {
  if (end <= start) return identity;
  let total = end - start;
  let nw = resolveParWorkers(workers, total);
  if (nw <= 1) {
    let acc = identity;
    let i = start;
    while (i < end) {
      let item = invokeParMapFn<T>(mapFn, i);
      acc = invokeParCombine<T>(combine, acc, item);
      i += 1;
    }
    return acc;
  }

  let esz: usize = (sizeof(usize) as usize) if comptimeIsRefType<T>() else (sizeof(T) as usize);
  if (esz < 1) esz = 8;
  let partialsBase = alloc(esz * (nw as usize));
  let tids = new Vector<i32>(nw);
  let tasks = new Vector<ParReduceTask<T>>(nw);
  let baseChunk = total / nw;
  let rem = total % nw;

  let cur = start;
  let w: isize = 0;
  while (w < nw) {
    let sliceLen = baseChunk + (1 if w < rem else 0);
    let lo = cur;
    let hi = lo + sliceLen;
    cur = hi;
    let slot: T*;
    unsafe {
      slot = (partialsBase + (w as usize) * esz) as T*;
    }
    let task = new ParReduceTask<T>(lo, hi, identity, mapFn, combine, slot);
    tasks.push(task);
    if (w > 0) {
      let tid = spawnTaskRunner(task);
      tids.push(tid);
    }
    w += 1;
  }

  // Main thread executes partition 0.
  tasks.getUnchecked(0).run();

  // Join workers (or execute inline if spawning failed for that slot).
  let k: isize = 1;
  while (k < nw) {
    let tid = tids.getUnchecked(k - 1);
    if (tid > 0) {
      let _ = threadJoin(tid);
    } else {
      tasks.getUnchecked(k).run();
    }
    k += 1;
  }

  // Combine in fixed deterministic order 0..nw-1.
  let acc: T;
  unsafe {
    acc = (partialsBase as T*)[0];
  }
  let m: isize = 1;
  while (m < nw) {
    let part: T;
    unsafe {
      part = ((partialsBase + (m as usize) * esz) as T*)[0];
    }
    acc = invokeParCombine<T>(combine, acc, part);
    m += 1;
  }
  return acc;
}

class ParMapTask<T> extends TaskRunner implements Send {
  start: isize;
  lo: isize;
  hi: isize;
  mapFn: (isize) => T;
  outBase: usize;
  elemSize: usize;

  constructor(start: isize, lo: isize, hi: isize, mapFn: (isize) => T, outBase: usize, elemSize: usize) {
    this.start = start;
    this.lo = lo;
    this.hi = hi;
    this.mapFn = mapFn;
    this.outBase = outBase;
    this.elemSize = elemSize;
  }

  override run(): void {
    let i = this.lo;
    while (i < this.hi) {
      let val = invokeParMapFn<T>(this.mapFn, i);
      let off = (i - this.start) as usize;
      unsafe {
        let dst = (this.outBase + off * this.elemSize) as T*;
        dst[0] = val;
      }
      i += 1;
    }
  }
}

export function parMap<T>(start: isize, end: isize, mapFn: (isize) => T, workers: isize = 0): Vector<T> {
  let total = end - start;
  if (total <= 0) return new Vector<T>(0);
  let nw = resolveParWorkers(workers, total);
  let out = new Vector<T>(total);
  if (nw <= 1) {
    let i = start;
    while (i < end) {
      out.push(invokeParMapFn<T>(mapFn, i));
      i += 1;
    }
    return out;
  }

  let esz: usize = (sizeof(usize) as usize) if comptimeIsRefType<T>() else (sizeof(T) as usize);
  if (esz < 1) esz = 8;
  let buf = alloc(esz * (total as usize));
  let tids = new Vector<i32>(nw);
  let tasks = new Vector<ParMapTask<T>>(nw);
  let baseChunk = total / nw;
  let rem = total % nw;

  let cur = start;
  let w: isize = 0;
  while (w < nw) {
    let sliceLen = baseChunk + (1 if w < rem else 0);
    let lo = cur;
    let hi = lo + sliceLen;
    cur = hi;
    let task = new ParMapTask<T>(start, lo, hi, mapFn, buf, esz);
    tasks.push(task);
    if (w > 0) {
      let tid = spawnTaskRunner(task);
      tids.push(tid);
    }
    w += 1;
  }

  tasks.getUnchecked(0).run();
  let k: isize = 1;
  while (k < nw) {
    let tid = tids.getUnchecked(k - 1);
    if (tid > 0) {
      let _ = threadJoin(tid);
    } else {
      tasks.getUnchecked(k).run();
    }
    k += 1;
  }

  let j: isize = 0;
  while (j < total) {
    let item: T;
    unsafe {
      item = ((buf + (j as usize) * esz) as T*)[0];
    }
    out.push(item);
    j += 1;
  }
  return out;
}
