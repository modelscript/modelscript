// SPDX-License-Identifier: AGPL-3.0-or-later
// Synchronized unbounded FIFO channel (`Channel<T>`). Non-blocking by design: `tryReceive` returns `none` when empty.
import { Deque } from "@modelscript/std/coll/deque";
import { Option } from "@modelscript/std/core/option";
import { Mutex } from "./mutex";

export class Channel<T> {
  queue: Deque<T>;
  closed: bool;
  private lock: Mutex;

  constructor() {
    this.queue = new Deque<T>(8);
    this.closed = false;
    this.lock = new Mutex();
  }

  // Returns false (dropping the value) once the channel is closed.
  send(value: T): bool {
    this.lock.lock();
    defer this.lock.unlock();
    if (this.closed) return false;
    this.queue.pushBack(value);
    return true;
  }

  tryReceive(): Option<T> {
    this.lock.lock();
    defer this.lock.unlock();
    return this.queue.popFront();
  }

  len(): isize {
    this.lock.lock();
    defer this.lock.unlock();
    return this.queue.len;
  }

  isEmpty(): bool {
    this.lock.lock();
    defer this.lock.unlock();
    return this.queue.len == 0;
  }

  close(): void {
    this.lock.lock();
    defer this.lock.unlock();
    this.closed = true;
  }

  isClosed(): bool {
    this.lock.lock();
    defer this.lock.unlock();
    return this.closed;
  }

  // Closed and fully drained: no value will ever arrive again.
  isFinished(): bool {
    this.lock.lock();
    defer this.lock.unlock();
    return this.closed && this.queue.len == 0;
  }
}
