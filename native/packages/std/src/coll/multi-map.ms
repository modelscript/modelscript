// SPDX-License-Identifier: AGPL-3.0-or-later
// Multi-value hash map (`MultiMap<K, V>`) backed by `HashMap<K, Vector<V>>`.
// Key type `K` must provide `hash(): u64` and `equals(other: K): bool`.
import { Arena } from "@modelscript/std/mem/arena";
import { HashMap } from "./hash-map";
import { Vector } from "./vector";

export class MultiMap<K, V> {
  private map: HashMap<K, Vector<V>>;
  private valueCount: isize;

  constructor(initCap: isize = 8) {
    this.map = new HashMap<K, Vector<V>>(initCap);
    this.map.ownRcValues();
    this.valueCount = 0;
  }

  add(key: K, value: V): void {
    let existing = this.map.get(key);
    if (existing != null) {
      existing.push(value);
    } else {
      let bucket = new Vector<V>(8);
      bucket.push(value);
      this.map.put(key, bucket);
    }
    this.valueCount += 1;
  }

  get(key: K): Vector<V>? {
    return this.map.get(key);
  }

  has(key: K): bool {
    return this.map.contains(key);
  }

  removeKey(key: K): bool {
    let existing = this.map.get(key);
    if (existing == null) return false;
    this.valueCount -= existing.len;
    if (this.valueCount < 0) this.valueCount = 0;
    return this.map.remove(key);
  }

  keyCount(): isize {
    return this.map.len;
  }

  totalValues(): isize {
    return this.valueCount;
  }

  keys(): Vector<K> {
    let initCap = this.map.len if this.map.len > 8 else 8;
    let out = new Vector<K>(initCap);
    let n = this.map.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.map.slotUsed(i)) {
        out.push(this.map.slotKey(i));
      }
    }
    return out;
  }

  clear(): void {
    this.map.clear();
    this.valueCount = 0;
  }
}
