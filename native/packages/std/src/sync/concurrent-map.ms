// SPDX-License-Identifier: AGPL-3.0-or-later
// Mutex-guarded hash map (`ConcurrentHashMap<K, V>`).
// Key type `K` must provide `hash(): u64` and `equals(other: K): bool`.
import { HashMap } from "@modelscript/std/coll/hash-map";
import { Mutex, MutexGuard } from "./mutex";

export class ConcurrentHashMap<K, V> {
  private map: HashMap<K, V>;
  private lock: Mutex;

  constructor(initCap: isize = 8) {
    this.map = new HashMap<K, V>(initCap);
    this.lock = new Mutex();
  }

  set(key: K, value: V): void {
    let _guard = new MutexGuard(this.lock);
    this.map.put(key, value);
  }

  get(key: K): V? {
    let _guard = new MutexGuard(this.lock);
    return this.map.get(key);
  }

  has(key: K): bool {
    let _guard = new MutexGuard(this.lock);
    return this.map.contains(key);
  }

  remove(key: K): bool {
    let _guard = new MutexGuard(this.lock);
    return this.map.remove(key);
  }

  len(): isize {
    let _guard = new MutexGuard(this.lock);
    return this.map.len;
  }

  isEmpty(): bool {
    let _guard = new MutexGuard(this.lock);
    return this.map.len == 0;
  }

  clear(): void {
    let _guard = new MutexGuard(this.lock);
    this.map.clear();
  }

  getOrInsert(key: K, value: V): V {
    let _guard = new MutexGuard(this.lock);
    let existing = this.map.get(key);
    if (existing != null) {
      return existing;
    }
    this.map.put(key, value);
    return value;
  }
}
