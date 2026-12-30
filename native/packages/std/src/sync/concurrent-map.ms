// SPDX-License-Identifier: AGPL-3.0-or-later
// N-way sharded reader-writer-locked hash map (`ConcurrentHashMap<K, V>`).
// Key type `K` must provide `hash(): u64` and `equals(other: K): bool`.
import { HashMap } from "@modelscript/std/coll/hash-map";
import { Vector } from "@modelscript/std/coll/vector";
import { ReadGuard, RwLock, WriteGuard } from "./rwlock";

class MapShard<K, V> {
  map: HashMap<K, V>;
  lock: RwLock;

  constructor(initCap: isize) {
    this.map = new HashMap<K, V>(initCap);
    this.lock = new RwLock();
  }
}

function normalizeShardCount(requested: isize): isize {
  let n = requested;
  if (n < 1) n = 1;
  if (n > 256) n = 256;
  let pow2: isize = 1;
  while (pow2 < n) {
    pow2 = pow2 << 1;
  }
  return pow2;
}

export class ConcurrentHashMap<K, V> {
  private shards: Vector<MapShard<K, V>>;
  private shardMask: usize;
  private numShards: isize;

  constructor(initCap: isize = 8, shardCount: isize = 16) {
    let sc = normalizeShardCount(shardCount);
    let perShardCap = (initCap + sc - 1) / sc;
    if (perShardCap < 4) perShardCap = 4;
    this.numShards = sc;
    this.shardMask = (sc - 1) as usize;
    this.shards = new Vector<MapShard<K, V>>(sc);
    let i: isize = 0;
    while (i < sc) {
      this.shards.push(new MapShard<K, V>(perShardCap));
      i += 1;
    }
  }

  private shardFor(key: K): MapShard<K, V> {
    let h = key.hash();
    let idx = (((h ^ (h >> (32 as u64))) as usize) & this.shardMask) as isize;
    return this.shards.getUnchecked(idx);
  }

  static withShards(shardCount: isize, initCap: isize = 8): ConcurrentHashMap<K, V> {
    return new ConcurrentHashMap<K, V>(initCap, shardCount);
  }

  shardCount(): isize {
    return this.numShards;
  }

  set(key: K, value: V): void {
    let shard = this.shardFor(key);
    let _guard = new WriteGuard(shard.lock);
    shard.map.put(key, value);
  }

  get(key: K): V? {
    let shard = this.shardFor(key);
    let _guard = new ReadGuard(shard.lock);
    return shard.map.get(key);
  }

  has(key: K): bool {
    let shard = this.shardFor(key);
    let _guard = new ReadGuard(shard.lock);
    return shard.map.contains(key);
  }

  remove(key: K): bool {
    let shard = this.shardFor(key);
    let _guard = new WriteGuard(shard.lock);
    return shard.map.remove(key);
  }

  len(): isize {
    let total: isize = 0;
    let i: isize = 0;
    while (i < this.numShards) {
      let shard = this.shards.getUnchecked(i);
      let _guard = new ReadGuard(shard.lock);
      total += shard.map.len;
      i += 1;
    }
    return total;
  }

  isEmpty(): bool {
    let i: isize = 0;
    while (i < this.numShards) {
      let shard = this.shards.getUnchecked(i);
      let _guard = new ReadGuard(shard.lock);
      if (shard.map.len != 0) return false;
      i += 1;
    }
    return true;
  }

  clear(): void {
    let i: isize = 0;
    while (i < this.numShards) {
      let shard = this.shards.getUnchecked(i);
      let _guard = new WriteGuard(shard.lock);
      shard.map.clear();
      i += 1;
    }
  }

  getOrInsert(key: K, value: V): V {
    let shard = this.shardFor(key);
    let _guard = new WriteGuard(shard.lock);
    let existing = shard.map.get(key);
    if (existing != null) {
      return existing;
    }
    shard.map.put(key, value);
    return value;
  }
}
