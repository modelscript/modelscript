// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array, createChunkedUint32Array } from "../core/array";
import { UnmanagedMap64, createMap64 } from "../core/hashmap";

/**
 * Bidirectional dictionary mapping 64-bit FNV-1a entity hashes to dense 32-bit `EntityId`s.
 */
@unmanaged
export class EntityDictionary {
  /** Hash map from 64-bit IRI hash to 1-based dense `EntityId`. */
  hashToId: UnmanagedMap64;       // maps u64 hash -> dense u32 EntityId
  /** Reverse lookup table from `EntityId` to lower 32 bits of the 64-bit hash. */
  idToHashLo: ChunkedUint32Array; // dense u32 EntityId -> hash low 32 bits
  /** Reverse lookup table from `EntityId` to upper 32 bits of the 64-bit hash. */
  idToHashHi: ChunkedUint32Array; // dense u32 EntityId -> hash high 32 bits
  /** Total number of interned entities. */
  entityCount: u32;

  /** Initializes the hash map and reverse lookup arrays with the given initial capacity. */
  init(initialCapacity: u32 = 1024): void {
    this.hashToId = changetype<UnmanagedMap64>(createMap64());
    this.idToHashLo = createChunkedUint32Array(initialCapacity);
    this.idToHashHi = createChunkedUint32Array(initialCapacity);
    this.entityCount = 0;
  }

  /** Returns the existing dense `EntityId` for `hash64` or allocates a new one. */
  getOrCreate(hash64: u64): u32 {
    if (hash64 == 0) return 0;
    if (this.hashToId.has(hash64)) {
      return this.hashToId.get(hash64) as u32;
    }
    let id = ++this.entityCount;
    this.hashToId.set(hash64, id);
    this.idToHashLo.set(id, (hash64 & 0xffffffff) as u32);
    this.idToHashHi.set(id, ((hash64 >> 32) & 0xffffffff) as u32);
    return id;
  }

  /** Returns or allocates a dense `EntityId` from split low/high 32-bit hash words. */
  getOrCreateSplit(hashLo: u32, hashHi: u32): u32 {
    let hash64 = ((hashHi as u64) << 32) | (hashLo as u64);
    return this.getOrCreate(hash64);
  }

  /** Reconstructs the 64-bit hash for a dense `entityId`, or returns `0` if out of range. */
  getHash64(entityId: u32): u64 {
    if (entityId == 0 || entityId > this.entityCount) return 0;
    let lo = this.idToHashLo.get(entityId) as u64;
    let hi = this.idToHashHi.get(entityId) as u64;
    return (hi << 32) | lo;
  }

  /** Returns the lower 32 bits of the 64-bit hash for `entityId`. */
  getHashLo(entityId: u32): u32 {
    if (entityId == 0 || entityId > this.entityCount) return 0;
    return this.idToHashLo.get(entityId);
  }

  /** Returns the upper 32 bits of the 64-bit hash for `entityId`. */
  getHashHi(entityId: u32): u32 {
    if (entityId == 0 || entityId > this.entityCount) return 0;
    return this.idToHashHi.get(entityId);
  }

  /** Resets all entity mappings and clears the dictionary. */
  clear(): void {
    this.hashToId.clear();
    this.idToHashLo.clear();
    this.idToHashHi.clear();
    this.entityCount = 0;
  }
}
