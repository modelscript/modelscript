// SPDX-License-Identifier: AGPL-3.0-or-later
// Synchronized unbounded FIFO channel (`Channel<T>`). Non-blocking by design: `tryReceive` returns `none` when empty.
import { Deque } from "@modelscript/std/coll/deque";
import { Option } from "@modelscript/std/core/option";
import { Mutex, MutexGuard } from "./mutex";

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
    let _guard = new MutexGuard(this.lock);
    if (this.closed) return false;
    this.queue.pushBack(value);
    return true;
  }

  tryReceive(): Option<T> {
    let _guard = new MutexGuard(this.lock);
    return this.queue.popFront();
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
    let _guard = new MutexGuard(this.lock);
    this.closed = true;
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
