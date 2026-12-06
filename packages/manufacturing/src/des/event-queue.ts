// SPDX-License-Identifier: AGPL-3.0-or-later

/** Event entry stored in the discrete-event simulation priority queue. */
export interface DesEvent<T = unknown> {
  id: number;
  timeSec: number;
  type: string;
  payload: T;
}

/** Deterministic min-heap priority queue ordered by `(timeSec, id)`. */
export class BinaryHeapEventQueue<T = unknown> {
  readonly #heap: DesEvent<T>[] = [];
  #nextId = 1;

  get size(): number {
    return this.#heap.length;
  }

  push(timeSec: number, type: string, payload: T): number {
    const id = this.#nextId++;
    const event: DesEvent<T> = { id, timeSec, type, payload };
    this.#heap.push(event);
    this.#siftUp(this.#heap.length - 1);
    return id;
  }

  peek(): DesEvent<T> | undefined {
    return this.#heap[0];
  }

  pop(): DesEvent<T> | undefined {
    if (this.#heap.length === 0) {
      return undefined;
    }
    const top = this.#heap[0];
    const last = this.#heap.pop();
    if (this.#heap.length > 0 && last !== undefined) {
      this.#heap[0] = last;
      this.#siftDown(0);
    }
    return top;
  }

  #compare(a: DesEvent<T>, b: DesEvent<T>): number {
    if (a.timeSec !== b.timeSec) {
      return a.timeSec - b.timeSec;
    }
    return a.id - b.id;
  }

  #siftUp(index: number): void {
    let idx = index;
    while (idx > 0) {
      const parentIdx = (idx - 1) >> 1;
      const current = this.#heap[idx];
      const parent = this.#heap[parentIdx];
      if (!current || !parent || this.#compare(current, parent) >= 0) {
        break;
      }
      this.#heap[idx] = parent;
      this.#heap[parentIdx] = current;
      idx = parentIdx;
    }
  }

  #siftDown(index: number): void {
    let idx = index;
    const len = this.#heap.length;
    while (true) {
      const left = idx * 2 + 1;
      const right = idx * 2 + 2;
      let smallest = idx;

      const smallestNode = this.#heap[smallest];
      const leftNode = left < len ? this.#heap[left] : undefined;
      if (smallestNode && leftNode && this.#compare(leftNode, smallestNode) < 0) {
        smallest = left;
      }

      const bestNode = this.#heap[smallest];
      const rightNode = right < len ? this.#heap[right] : undefined;
      if (bestNode && rightNode && this.#compare(rightNode, bestNode) < 0) {
        smallest = right;
      }

      if (smallest === idx) {
        break;
      }
      const current = this.#heap[idx];
      const swapTarget = this.#heap[smallest];
      if (!current || !swapTarget) {
        break;
      }
      this.#heap[idx] = swapTarget;
      this.#heap[smallest] = current;
      idx = smallest;
    }
  }
}

/** Creates a deterministic Mulberry32 pseudo-random number generator yielding `[0, 1)`. */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
