// SPDX-License-Identifier: AGPL-3.0-or-later
// Core idiomatic traits for ModelScript standard library interfaces.

export interface Hasher {
  hashBytes(ptr: usize, len: i32): u64;
}

export interface ByteAllocator {
  alloc(bytes: i32): usize;
  free(ptr: usize): i32;
}

export interface Codec {
  encode(valPtr: usize, outBuf: usize): i32;
  decode(inPtr: usize, inLen: i32): usize;
}

export interface Integrator {
  step(t: f64, dt: f64, yPtr: ptr<f64>, n: i32): i32;
}

export interface Solver {
  solve(reqPtr: usize): i32;
}

export struct FnvHasher {
  seed: u64;
}

extend FnvHasher implements Hasher {
  hashBytes(ptr: usize, len: i32): u64 {
    let h: u64 = 14695981039346656037 as u64;
    for (let i: i32 = 0; i < len; i += 1) {
      h = h ^ (load<u8>(ptr + (i as usize)) as u64);
      h = h * (1099511628211 as u64);
    }
    return h;
  }
}
