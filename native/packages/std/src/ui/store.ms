// SPDX-License-Identifier: AGPL-3.0-or-later
// Cross-component reactive signals and batched notification store (`@modelscript/std/ui/store`).
import { Vector } from "@modelscript/std/coll/vector";

// Wrapped callback entry so `Vector<...>` holds a concrete struct rather than a bare function type.
export struct SignalSubscriber<T> {
  id: i32;
  active: bool;
  cb: (T) => void;
}

export struct BatchFlusher {
  active: bool;
  flush: () => void;
}

// Scoped transaction batcher that coalesces signal notifications until the outermost batch exits.
export class ReactiveStore {
  batchDepth: i32;
  flushers: Vector<BatchFlusher>;

  constructor() {
    this.batchDepth = 0;
    this.flushers = new Vector<BatchFlusher>(8);
  }

  isBatching(): bool {
    return this.batchDepth > 0;
  }

  beginBatch(): void {
    this.batchDepth += 1;
  }

  endBatch(): void {
    if (this.batchDepth <= 0) return;
    this.batchDepth -= 1;
    if (this.batchDepth == 0) {
      this.flushPending();
    }
  }

  scheduleFlush(flush: () => void): void {
    let entry: BatchFlusher = BatchFlusher { active: true, flush: flush };
    this.flushers.push(entry);
  }

  flushPending(): void {
    if (this.flushers.len == 0) return;
    // Swap out the queue so re-entrant updates inside subscribers enqueue cleanly.
    let pending = this.flushers;
    this.flushers = new Vector<BatchFlusher>(8);
    let i: isize = 0;
    while (i < pending.len) {
      let entry = pending.getUnchecked(i);
      if (entry.active) {
        let f = entry.flush;
        f();
      }
      i += 1;
    }
  }

  batch(fn: () => void): void {
    this.beginBatch();
    fn();
    this.endBatch();
  }
}

export function batchUpdate(store: ReactiveStore, fn: () => void): void {
  store.batch(fn);
}

// Observable reactive state container with version tracking and optional batched notifications.
export class ReactiveSignal<T> {
  value: T;
  ver: i32;
  nextId: i32;
  subscribers: Vector<SignalSubscriber<T>>;
  store: ReactiveStore?;
  dirty: bool;
  queued: bool;

  constructor(initial: T) {
    this.value = initial;
    this.ver = 0;
    this.nextId = 1;
    this.subscribers = new Vector<SignalSubscriber<T>>(8);
    this.store = null;
    this.dirty = false;
    this.queued = false;
  }

  attachStore(store: ReactiveStore): void {
    this.store = store;
  }

  get(): T {
    return this.value;
  }

  set(val: T): void {
    this.value = val;
    this.ver += 1;
    let st = this.store;
    if (st != null && st.isBatching()) {
      this.dirty = true;
      if (!this.queued) {
        this.queued = true;
        st.scheduleFlush(() => {
          this.flushPending();
        });
      }
      return;
    }
    this.dirty = false;
    this.notify();
  }

  flushPending(): void {
    this.queued = false;
    if (!this.dirty) return;
    this.dirty = false;
    this.notify();
  }

  subscribe(cb: (T) => void): i32 {
    let id = this.nextId;
    this.nextId += 1;
    let entry: SignalSubscriber<T> = SignalSubscriber<T> {
      id: id,
      active: true,
      cb: cb,
    };
    this.subscribers.push(entry);
    return id;
  }

  unsubscribe(id: i32): void {
    let i: isize = 0;
    while (i < this.subscribers.len) {
      let entry = this.subscribers.getUnchecked(i);
      if (entry.active && entry.id == id) {
        entry.active = false;
        this.subscribers.setUnchecked(i, entry);
        return;
      }
      i += 1;
    }
  }

  version(): i32 {
    return this.ver;
  }

  subscriberCount(): i32 {
    let count: i32 = 0;
    let i: isize = 0;
    while (i < this.subscribers.len) {
      let entry = this.subscribers.getUnchecked(i);
      if (entry.active) {
        count += 1;
      }
      i += 1;
    }
    return count;
  }

  private notify(): void {
    let count = this.subscribers.len;
    let val = this.value;
    let i: isize = 0;
    while (i < count) {
      let entry = this.subscribers.getUnchecked(i);
      if (entry.active) {
        let cb = entry.cb;
        cb(val);
      }
      i += 1;
    }
  }
}
