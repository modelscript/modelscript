// SPDX-License-Identifier: AGPL-3.0-or-later
// Synchronized bounded or unbounded FIFO channel (`Channel<T>`).
// Supports non-blocking `trySend()` / `tryReceive()` / `tryReceiveStatus()`,
// blocking `send()` / `receive()` via `atomicWait32` / `atomicNotify`,
// split RAII `Sender<T>` / `Receiver<T>` handles, and async `recvAsync()`.
import { Closeable } from "@modelscript/std/core/closeable";
import { Deque } from "@modelscript/std/coll/deque";
import { Vector } from "@modelscript/std/coll/vector";
import { Waker } from "./executor";
import { Mutex, MutexGuard } from "./mutex";

export enum RecvStatus<T> {
  Ok(T),
  Empty,
  Closed,
}

export struct ChannelRecvFuture<T> {
  ch: Channel<T>;
  done: bool;
  closed: bool;
  result: T?;

  poll(): bool {
    if (this.done) return true;
    let st = this.ch.tryReceiveStatus();
    switch (st) {
      Empty => {
        return false;
      }
      Ok(v) => {
        this.result = v;
        this.done = true;
        return true;
      }
      Closed => {
        this.result = null;
        this.closed = true;
        this.done = true;
        return true;
      }
    }
    return false;
  }
}

export class Channel<T> {
  private queue: Deque<T>;
  private waiters: Deque<Waker>;
  private cap: isize;
  private closed: bool;
  private epoch: i32;
  private spaceEpoch: i32;
  private senderCount: i32;
  private lock: Mutex;

  constructor(capacity: isize = 0) {
    let initCap: isize = 8;
    if (capacity > 0 && capacity < initCap) initCap = capacity;
    this.queue = new Deque<T>(initCap);
    this.waiters = new Deque<Waker>(8);
    this.cap = capacity if capacity > 0 else 0;
    this.closed = false;
    this.lock = new Mutex();
    atomicStore(&this.epoch, 0, 0);
    atomicStore(&this.spaceEpoch, 0, 0);
    atomicStore(&this.senderCount, 0, 0);
  }

  static bounded(capacity: isize): Channel<T> {
    let c: isize = capacity if capacity > 0 else 1;
    return new Channel<T>(c);
  }

  capacity(): isize {
    return this.cap;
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

  private popOneWaiterLocked(): Waker? {
    while (this.waiters.len > 0) {
      let w = this.waiters.get(0);
      this.waiters.popFront();
      if (!w.executor.isDone(w.taskId)) {
        return w;
      }
    }
    return null;
  }

  // Non-blocking send; returns false if closed or (when bounded) currently full.
  trySend(value: T): bool {
    let wakeWaker: Waker? = null;
    {
      let _guard = new MutexGuard(this.lock);
      if (this.closed) return false;
      if (this.cap > 0 && this.queue.len >= this.cap) return false;
      this.queue.pushBack(value);
      atomicAdd(&this.epoch, 1, 0);
      wakeWaker = this.popOneWaiterLocked();
    }
    atomicNotify(&this.epoch, 1);
    if (wakeWaker != null) {
      let w = wakeWaker;
      w.wake();
    }
    return true;
  }

  // Returns false (dropping the value) once the channel is closed.
  // For bounded channels, blocks via `atomicWait32` until space is available or closed.
  send(value: T): bool {
    while (true) {
      let wakeWaker: Waker? = null;
      let seenSpace: i32 = 0;
      let needWait = false;
      {
        let _guard = new MutexGuard(this.lock);
        if (this.closed) return false;
        if (this.cap > 0 && this.queue.len >= this.cap) {
          seenSpace = atomicLoad(&this.spaceEpoch, 0);
          needWait = true;
        } else {
          this.queue.pushBack(value);
          atomicAdd(&this.epoch, 1, 0);
          wakeWaker = this.popOneWaiterLocked();
        }
      }
      if (needWait) {
        atomicWait32(&this.spaceEpoch, seenSpace, -1);
        continue;
      }
      atomicNotify(&this.epoch, 1);
      if (wakeWaker != null) {
        let w = wakeWaker;
        w.wake();
      }
      return true;
    }
    return false;
  }

  tryReceive(): T? {
    let got: T? = null;
    let notifySpace = false;
    {
      let _guard = new MutexGuard(this.lock);
      got = this.queue.popFront();
      if (got != null && this.cap > 0) {
        atomicAdd(&this.spaceEpoch, 1, 0);
        notifySpace = true;
      }
    }
    if (notifySpace) {
      atomicNotify(&this.spaceEpoch, 1);
    }
    return got;
  }

  tryReceiveStatus(): RecvStatus<T> {
    let status = RecvStatus<T>.Empty;
    let notifySpace = false;
    {
      let _guard = new MutexGuard(this.lock);
      if (this.queue.len > 0) {
        let val = this.queue.get(0);
        this.queue.popFront();
        if (this.cap > 0) {
          atomicAdd(&this.spaceEpoch, 1, 0);
          notifySpace = true;
        }
        status = RecvStatus<T>.Ok(val);
      } else if (this.closed) {
        status = RecvStatus<T>.Closed;
      }
    }
    if (notifySpace) {
      atomicNotify(&this.spaceEpoch, 1);
    }
    return status;
  }

  // Blocks via `atomicWait32` until a value arrives or the channel is closed and drained.
  receive(): RecvStatus<T> {
    while (true) {
      let seenEpoch: i32 = 0;
      let notifySpace = false;
      let gotOk = false;
      let gotClosed = false;
      let val: T? = null;
      {
        let _guard = new MutexGuard(this.lock);
        if (this.queue.len > 0) {
          val = this.queue.get(0);
          this.queue.popFront();
          if (this.cap > 0) {
            atomicAdd(&this.spaceEpoch, 1, 0);
            notifySpace = true;
          }
          gotOk = true;
        } else if (this.closed) {
          gotClosed = true;
        } else {
          seenEpoch = atomicLoad(&this.epoch, 0);
        }
      }
      if (gotOk) {
        if (notifySpace) {
          atomicNotify(&this.spaceEpoch, 1);
        }
        if (val != null) {
          return RecvStatus<T>.Ok(val);
        }
      }
      if (gotClosed) return RecvStatus<T>.Closed;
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
    let status = RecvStatus<T>.Empty;
    let notifySpace = false;
    {
      let _guard = new MutexGuard(this.lock);
      if (this.queue.len > 0) {
        let val = this.queue.get(0);
        this.queue.popFront();
        if (this.cap > 0) {
          atomicAdd(&this.spaceEpoch, 1, 0);
          notifySpace = true;
        }
        status = RecvStatus<T>.Ok(val);
      } else if (this.closed) {
        status = RecvStatus<T>.Closed;
      } else {
        this.registerWaiterLocked(w);
      }
    }
    if (notifySpace) {
      atomicNotify(&this.spaceEpoch, 1);
    }
    return status;
  }

  recvAsync(): ChannelRecvFuture<T> {
    return ChannelRecvFuture<T> { ch: this, done: false, closed: false, result: null };
  }

  addSender(): void {
    atomicAdd(&this.senderCount, 1, 0);
  }

  releaseSender(): void {
    let prev = atomicSub(&this.senderCount, 1, 0);
    if (prev <= 1) {
      this.close();
    }
  }

  sender(): Sender<T> {
    return new Sender<T>(this);
  }

  receiver(): Receiver<T> {
    return new Receiver<T>(this);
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
      atomicAdd(&this.spaceEpoch, 1, 0);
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
    atomicNotify(&this.spaceEpoch, -1);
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

export class Sender<T> implements Closeable {
  private ch: Channel<T>;
  private active: bool;

  constructor(ch: Channel<T>) {
    this.ch = ch;
    this.active = true;
    ch.addSender();
  }

  send(value: T): bool {
    if (!this.active) return false;
    return this.ch.send(value);
  }

  trySend(value: T): bool {
    if (!this.active) return false;
    return this.ch.trySend(value);
  }

  clone(): Sender<T> {
    return new Sender<T>(this.ch);
  }

  close(): void {
    if (this.active) {
      this.active = false;
      this.ch.releaseSender();
    }
  }
}

export class Receiver<T> {
  private ch: Channel<T>;

  constructor(ch: Channel<T>) {
    this.ch = ch;
  }

  receive(): RecvStatus<T> {
    return this.ch.receive();
  }

  tryReceive(): T? {
    return this.ch.tryReceive();
  }

  tryReceiveStatus(): RecvStatus<T> {
    return this.ch.tryReceiveStatus();
  }

  pollReceive(w: Waker): RecvStatus<T> {
    return this.ch.pollReceive(w);
  }

  recvAsync(): ChannelRecvFuture<T> {
    return this.ch.recvAsync();
  }
}
