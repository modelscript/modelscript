// SPDX-License-Identifier: AGPL-3.0-or-later
// Structured concurrency scopes (`Scope`, `syncScope`, `syncJoin`, `ScopedJoinHandle<T>`)
// and deadlock-free address-ordered multi-lock execution (`syncWhen2`).
import { Vector } from "@modelscript/std/coll/vector";
import { Closeable } from "@modelscript/std/core/closeable";
import { Send } from "@modelscript/std/core/ops";
import { CancellationSource, CancellationToken, Future, Promise } from "./future";
import { Locked } from "./mutex";

export class TaskRunner {
  run(): void {}
}

class TaskBox implements Send {
  runner: TaskRunner;

  constructor(runner: TaskRunner) {
    this.runner = runner;
  }
}

function taskBoxEntry(arg: usize): void {
  unsafe {
    let b = arg as TaskBox;
    b.runner.run();
  }
}

export function spawnTaskRunner(runner: TaskRunner): i32 {
  let box = new TaskBox(runner);
  return threadSpawn(taskBoxEntry, 0, box as usize);
}

class ClosureTask implements Send {
  fn: () => void;

  constructor(fn: () => void) {
    this.fn = fn;
  }
}

class ValueTask<T> extends TaskRunner implements Send {
  fn: () => T;
  promise: Promise<T>;

  constructor(fn: () => T, promise: Promise<T>) {
    this.fn = fn;
    this.promise = promise;
  }

  override run(): void {
    this.promise.resolve(invokeValueClosure<T>(this.fn));
  }
}

function invokeVoidClosure(f: () => void): void {
  f();
}

function closureTaskEntry(arg: usize): void {
  unsafe {
    let task = arg as ClosureTask;
    invokeVoidClosure(task.fn);
  }
}

function invokeValueClosure<T>(f: () => T): T {
  return f();
}

export struct JoinPair<A, B> {
  first: A;
  second: B;
}

export class ScopedJoinHandle<T> {
  private fut: Future<T>;
  private tid: i32;
  private joined: bool;

  constructor(fut: Future<T>, tid: i32) {
    this.fut = fut;
    this.tid = tid;
    this.joined = tid <= 0;
  }

  join(): T {
    if (!this.joined && this.tid > 0) {
      this.joined = true;
      let _ = threadJoin(this.tid);
    }
    return this.fut.blockOn();
  }
}

export class Scope implements Closeable {
  private tids: Vector<i32>;
  private cancelSrc: CancellationSource;
  private closed: bool;

  constructor() {
    this.tids = new Vector<i32>(4);
    this.cancelSrc = new CancellationSource();
    this.closed = false;
  }

  token(): CancellationToken {
    return this.cancelSrc.token();
  }

  cancel(): void {
    this.cancelSrc.cancel();
  }

  isCancelled(): bool {
    return this.cancelSrc.isCancelled();
  }

  spawn(fn: () => void): void {
    let task = new ClosureTask(fn);
    let tid = threadSpawn(closureTaskEntry, 0, task as usize);
    if (tid > 0) {
      this.tids.push(tid);
    } else {
      // Graceful single-threaded fallback (WASI / baremetal without shared-memory workers).
      invokeVoidClosure(fn);
    }
  }

  spawnValue<T>(fn: () => T): ScopedJoinHandle<T> {
    let p = new Promise<T>();
    let task = new ValueTask<T>(fn, p);
    let tid = spawnTaskRunner(task);
    if (tid > 0) {
      this.tids.push(tid);
      return new ScopedJoinHandle<T>(p.future(), tid);
    }
    p.resolve(invokeValueClosure<T>(fn));
    return new ScopedJoinHandle<T>(p.future(), -1);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    let i: isize = 0;
    while (i < this.tids.len) {
      let tid = this.tids.getUnchecked(i);
      if (tid > 0) {
        let _ = threadJoin(tid);
      }
      i += 1;
    }
    this.tids.clear();
  }
}

export function syncScope<R>(body: (Scope) => R): R rethrows {
  let s = new Scope();
  try {
    return body(s);
  } finally {
    s.close();
  }
}

export function syncJoin<A, B>(fa: () => A, fb: () => B): JoinPair<A, B> {
  let p = new Promise<B>();
  let task = new ValueTask<B>(fb, p);
  let tid = spawnTaskRunner(task);
  let a = invokeValueClosure<A>(fa);
  let b: B;
  if (tid > 0) {
    let _ = threadJoin(tid);
    b = p.future().blockOn();
  } else {
    b = invokeValueClosure<B>(fb);
  }
  return JoinPair<A, B> { first: a, second: b };
}

// Acquires two `Locked<T>` mutexes in canonical memory-address order so deadlock is impossible.
export function syncWhen2<A, B, R>(a: Locked<A>, b: Locked<B>, body: (A, B) => R): R rethrows {
  let addrA = a as usize;
  let addrB = b as usize;
  if (addrA == addrB) {
    a.mutex.lock();
    try {
      return body(a.value, b.value);
    } finally {
      a.mutex.unlock();
    }
  }
  if (addrA < addrB) {
    a.mutex.lock();
    b.mutex.lock();
    try {
      return body(a.value, b.value);
    } finally {
      b.mutex.unlock();
      a.mutex.unlock();
    }
  }
  b.mutex.lock();
  a.mutex.lock();
  try {
    return body(a.value, b.value);
  } finally {
    a.mutex.unlock();
    b.mutex.unlock();
  }
}
