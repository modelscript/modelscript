// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified wakeup and task-context primitives (`Parker`, `TaskContext`, `Awaitable<T>`).
import { Waker } from "./executor";

const PARKER_EMPTY: i32 = 0;
const PARKER_NOTIFIED: i32 = 1;
const PARKER_PARKED: i32 = 2;

const WAKE_NOOP: i32 = 0;
const WAKE_PARKER: i32 = 1;
const WAKE_WAKER: i32 = 2;
const WAKE_RAW: i32 = 3;

export class Parker {
  state: i32;

  constructor() {
    atomicStore(&this.state, PARKER_EMPTY, 0);
  }

  park(): void {
    if (atomicExchange(&this.state, PARKER_EMPTY, 0) == PARKER_NOTIFIED) return;
    if (atomicCas(&this.state, PARKER_EMPTY, PARKER_PARKED, 0) == PARKER_EMPTY) {
      while (atomicLoad(&this.state, 0) == PARKER_PARKED) {
        atomicWait32(&this.state, PARKER_PARKED, -1);
      }
    }
    atomicStore(&this.state, PARKER_EMPTY, 0);
  }

  unpark(): void {
    if (atomicExchange(&this.state, PARKER_NOTIFIED, 0) == PARKER_PARKED) {
      atomicNotify(&this.state, 1);
    }
  }

  reset(): void {
    atomicStore(&this.state, PARKER_EMPTY, 0);
  }
}

class HeapWakerCell {
  waker: Waker;

  constructor(waker: Waker) {
    this.waker = waker;
  }
}

function invokeWakeFn(wakeFn: (usize) => void, data: usize): void {
  wakeFn(data);
}

export struct TaskContext {
  wakeKind: i32;
  wakeData: usize;
  wakeFn: ((usize) => void)?;

  wake(): void {
    if (this.wakeKind == WAKE_PARKER) {
      unsafe {
        let p = this.wakeData as Parker;
        p.unpark();
      }
      return;
    }
    if (this.wakeKind == WAKE_WAKER) {
      unsafe {
        let cell = this.wakeData as HeapWakerCell;
        cell.waker.wake();
      }
      return;
    }
    if (this.wakeKind == WAKE_RAW && this.wakeFn != null) {
      let fn = this.wakeFn;
      invokeWakeFn(fn, this.wakeData);
    }
  }

  static noop(): TaskContext {
    return TaskContext { wakeKind: WAKE_NOOP, wakeData: 0, wakeFn: null };
  }

  static fromRaw(wakeFn: (usize) => void, wakeData: usize): TaskContext {
    return TaskContext { wakeKind: WAKE_RAW, wakeData: wakeData, wakeFn: wakeFn };
  }

  static fromParker(p: Parker): TaskContext {
    return TaskContext { wakeKind: WAKE_PARKER, wakeData: p as usize, wakeFn: null };
  }

  static fromWaker(w: Waker): TaskContext {
    let cell = new HeapWakerCell(w);
    return TaskContext { wakeKind: WAKE_WAKER, wakeData: cell as usize, wakeFn: null };
  }
}

export interface Awaitable<T> {
  pollWithContext(cx: TaskContext*): bool;
  takeResult(): T;
}
