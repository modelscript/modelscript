// SPDX-License-Identifier: AGPL-3.0-or-later
// Content-Hashed Proof Memoization Cache (`ProofCache`).
// Open-addressed 1024-slot table keyed by dual 64-bit hashes over canonical query keys.
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { certKindName } from "./cert";

export const CACHE_MISS: i32 = -1;
export const CACHE_UNKNOWN: i32 = 0;
export const CACHE_PROVED: i32 = 1;
export const CACHE_DISPROVED: i32 = 2;

const CACHE_CAP: i32 = 1024;
const CACHE_MASK: i32 = 1023;

function hashFnv1a64(data: u8*, len: isize, seed: u64): u64 {
  let h = seed;
  let i: isize = 0;
  while (i < len) {
    unsafe { h = (h ^ (data[i] as u64)) * (1099511628211 as u64); }
    i += 1;
  }
  return h;
}

export class ProofCache {
  used: u8*;
  h1: u64*;
  h2: u64*;
  status: i32*;
  hits: i32;
  misses: i32;
  entries: i32;

  constructor() {
    unsafe { this.used = alloc(CACHE_CAP as usize) as u8*; }
    unsafe { this.h1 = alloc((CACHE_CAP as usize) * 8) as u64*; }
    unsafe { this.h2 = alloc((CACHE_CAP as usize) * 8) as u64*; }
    unsafe { this.status = alloc((CACHE_CAP as usize) * 4) as i32*; }
    this.hits = 0;
    this.misses = 0;
    this.entries = 0;
    this.reset();
  }

  reset(): void {
    for (let i = 0; i < CACHE_CAP; i += 1) {
      unsafe { this.used[i] = 0 as u8; }
      unsafe { this.h1[i] = 0 as u64; }
      unsafe { this.h2[i] = 0 as u64; }
      unsafe { this.status[i] = CACHE_MISS; }
    }
    this.hits = 0;
    this.misses = 0;
    this.entries = 0;
  }

  lookupBytes(data: u8*, len: isize): i32 {
    let k1 = hashFnv1a64(data, len, 14695981039346656037 as u64);
    let k2 = hashFnv1a64(data, len, 0x9e3779b97f4a7c15 as u64);
    let idx = (k1 as i32) & CACHE_MASK;
    for (let step = 0; step < 32; step += 1) {
      let slot = (idx + step) & CACHE_MASK;
      unsafe { if (this.used[slot] == (0 as u8)) break; }
      unsafe { if (this.h1[slot] == k1 && this.h2[slot] == k2) {
        this.hits += 1;
        return this.status[slot];
      } }
    }
    this.misses += 1;
    return CACHE_MISS;
  }

  storeBytes(data: u8*, len: isize, st: i32): void {
    let k1 = hashFnv1a64(data, len, 14695981039346656037 as u64);
    let k2 = hashFnv1a64(data, len, 0x9e3779b97f4a7c15 as u64);
    let idx = (k1 as i32) & CACHE_MASK;
    for (let step = 0; step < 32; step += 1) {
      let slot = (idx + step) & CACHE_MASK;
      unsafe { if (this.used[slot] == (0 as u8)) {
        this.used[slot] = 1 as u8;
        this.h1[slot] = k1;
        this.h2[slot] = k2;
        this.status[slot] = st;
        this.entries += 1;
        return;
      } }
      unsafe { if (this.h1[slot] == k1 && this.h2[slot] == k2) {
        this.status[slot] = st;
        return;
      } }
    }
    // Overwrite initial slot if probe window is full.
    unsafe { this.used[idx] = 1 as u8; }
    unsafe { this.h1[idx] = k1; }
    unsafe { this.h2[idx] = k2; }
    unsafe { this.status[idx] = st; }
  }

  lookup(key: String): i32 {
    return this.lookupBytes(key.data, key.len);
  }

  store(key: String, st: i32): void {
    this.storeBytes(key.data, key.len, st);
  }
}

let gDefaultProofCache: ProofCache? = null;

function getDefaultCache(): ProofCache {
  let c = gDefaultProofCache;
  if (c == null) {
    let nc = new ProofCache();
    gDefaultProofCache = nc;
    return nc;
  }
  return c;
}

export function proofCacheReset(): void {
  getDefaultCache().reset();
}

export function proofCacheLookup(key: String): i32 {
  return getDefaultCache().lookup(key);
}

export function proofCacheStore(key: String, st: i32): void {
  getDefaultCache().store(key, st);
}

export function proofCacheHits(): i32 {
  return getDefaultCache().hits;
}

export function proofCacheMisses(): i32 {
  return getDefaultCache().misses;
}

// Build a canonical, collision-free cache key tagged by certificate kind
// (`farkas`, `interval`, `lra`, `euf`, `horn`, `lrat`, `sos`, `egraph`, `direct`).
export function canonicalCertCacheKey(kind: i32, payload: String): String {
  let kn = certKindName(kind);
  let b = new ByteBuffer(64);
  b.writeString("ms-cert-cache-v2:" as u8*);
  b.writeView(kn);
  b.writeByte(':' as u8);
  b.writeDecimalI32(kind);
  b.writeByte(':' as u8);
  b.writeDecimalI32(payload.len as i32);
  b.writeByte('=' as u8);
  b.writeView(payload);
  return b.toView();
}

export function proofCacheLookupCert(kind: i32, payload: String): i32 {
  let key = canonicalCertCacheKey(kind, payload);
  return getDefaultCache().lookup(key);
}

export function proofCacheStoreCert(kind: i32, payload: String, st: i32): void {
  let key = canonicalCertCacheKey(kind, payload);
  getDefaultCache().store(key, st);
}
