// SPDX-License-Identifier: AGPL-3.0-or-later
// Synchronized unbounded FIFO channel (`Channel<T>`).
// Supports non-blocking `tryReceive()` / `tryReceiveStatus()`, blocking `receive()` via
// `atomicWait32` / `atomicNotify`, and cooperative async wakeups via `Executor` / `Waker`.
import { Deque } from "@modelscript/std/coll/deque";
import { Vector } from "@modelscript/std/coll/vector";
import { Waker } from "./executor";
import { Mutex, MutexGuard } from "./mutex";

export enum RecvStatus<T> {
  Ok(T),
  Empty,
  Closed,
}

export class Channel<T> {
  private queue: Deque<T>;
  private waiters: Deque<Waker>;
  private closed: bool;
  private epoch: i32;
  private lock: Mutex;

  constructor() {
    this.queue = new Deque<T>(8);
    this.waiters = new Deque<Waker>(8);
    this.closed = false;
    this.lock = new Mutex();
    atomicStore(&this.epoch, 0, 0);
  }

  private registerWaiterLocked(w: Waker): void {
    if (w.executor.isDone(w.taskId)) return;
    let i: isize = 0;
    while (i < this.waiters.len) {
      if (this.waiters.get(i).equals(w)) return;
      i += 1;
    }
    this.waiters.pushBack(w);
  }

  // Returns false (dropping the value) once the channel is closed.
  send(value: T): bool {
    let wakeTask = false;
    let wakeWaker: Waker? = null;
    {
      let _guard = new MutexGuard(this.lock);
      if (this.closed) return false;
      this.queue.pushBack(value);
      atomicAdd(&this.epoch, 1, 0);
      while (this.waiters.len > 0) {
        let w = this.waiters.get(0);
        this.waiters.popFront();
        if (!w.executor.isDone(w.taskId)) {
          wakeWaker = w;
          wakeTask = true;
          break;
        }
      }
    }
    atomicNotify(&this.epoch, 1);
    if (wakeTask && wakeWaker != null) {
      let w = wakeWaker;
      w.wake();
    }
    return true;
  }

  tryReceive(): T? {
    let _guard = new MutexGuard(this.lock);
    return this.queue.popFront();
  }

  tryReceiveStatus(): RecvStatus<T> {
    let _guard = new MutexGuard(this.lock);
    if (this.queue.len > 0) {
      let val = this.queue.get(0);
      this.queue.popFront();
      return RecvStatus<T>.Ok(val);
    }
    if (this.closed) return RecvStatus<T>.Closed;
    return RecvStatus<T>.Empty;
  }

  // Blocks via `atomicWait32` until a value arrives or the channel is closed and drained.
  receive(): RecvStatus<T> {
    while (true) {
      let seenEpoch: i32 = 0;
      {
        let _guard = new MutexGuard(this.lock);
        if (this.queue.len > 0) {
          let val = this.queue.get(0);
          this.queue.popFront();
          return RecvStatus<T>.Ok(val);
        }
        if (this.closed) return RecvStatus<T>.Closed;
        seenEpoch = atomicLoad(&this.epoch, 0);
      }
      atomicWait32(&this.epoch, seenEpoch, -1);
    }
    return RecvStatus<T>.Closed;
  }

  // Registers an async receiver waker to be woken on the next `send()` or `close()`.
  registerReceiverWaker(w: Waker): void {
    let _guard = new MutexGuard(this.lock);
    this.registerWaiterLocked(w);
  }

  // Atomically attempts to receive a value, registering `w` if the channel is empty and open.
  pollReceive(w: Waker): RecvStatus<T> {
    let _guard = new MutexGuard(this.lock);
    if (this.queue.len > 0) {
      let val = this.queue.get(0);
      this.queue.popFront();
      return RecvStatus<T>.Ok(val);
    }
    if (this.closed) return RecvStatus<T>.Closed;
    this.registerWaiterLocked(w);
    return RecvStatus<T>.Empty;
  }

  len(): isize {
    let _guard = new MutexGuard(this.lock);
    return this.queue.len;
  }

  isEmpty(): bool {
    let _guard = new MutexGuard(this.lock);
    return this.queue.len == 0;
  }

  close(): void {
    let toWake: Vector<Waker>? = null;
    {
      let _guard = new MutexGuard(this.lock);
      if (this.closed) return;
      this.closed = true;
      atomicAdd(&this.epoch, 1, 0);
      if (this.waiters.len > 0) {
        let list = new Vector<Waker>(this.waiters.len);
        while (this.waiters.len > 0) {
          let w = this.waiters.get(0);
          this.waiters.popFront();
          if (!w.executor.isDone(w.taskId)) {
            list.push(w);
          }
        }
        toWake = list;
      }
    }
    atomicNotify(&this.epoch, -1);
    if (toWake != null) {
      let list = toWake;
      let i: isize = 0;
      while (i < list.len) {
        list.getUnchecked(i).wake();
        i += 1;
      }
    }
  }

  isClosed(): bool {
    let _guard = new MutexGuard(this.lock);
    return this.closed;
  }

  // Closed and fully drained: no value will ever arrive again.
  isFinished(): bool {
    let _guard = new MutexGuard(this.lock);
    return this.closed && this.queue.len == 0;
  }
}
