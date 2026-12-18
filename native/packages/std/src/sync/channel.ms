// SPDX-License-Identifier: AGPL-3.0-or-later
// Unbounded FIFO channel (`Channel<T>`). Non-blocking by design: `tryReceive` returns `none` when empty.
import { Deque } from "@modelscript/std/coll/deque";
import { Option } from "@modelscript/std/core/option";

export class Channel<T> {
  queue: Deque<T>;
  closed: bool;

  constructor() {
    this.queue = new Deque<T>(8);
    this.closed = false;
  }

  // Returns false (dropping the value) once the channel is closed.
  send(value: T): bool {
    if (this.closed) return false;
    this.queue.pushBack(value);
    return true;
  }

  tryReceive(): Option<T> {
    return this.queue.popFront();
  }

  len(): isize {
    return this.queue.len;
  }

  close(): void {
    this.closed = true;
  }

  isClosed(): bool {
    return this.closed;
  }

  // Closed and fully drained: no value will ever arrive again.
  isFinished(): bool {
    return this.closed && this.queue.len == 0;
  }
}
