// SPDX-License-Identifier: AGPL-3.0-or-later
// Random numbers (`@modelscript/std/sys/random`): OS entropy and a fast seedable xorshift64* generator.
import { alloc } from "@modelscript/std/mem/arena";
import { Error } from "@modelscript/std/core/error";
import { fillRandomBytes } from "@modelscript/std/sys/pal/random";

export function fillSecureBytes(ptr: usize, len: usize): void throws Error {
  let n = fillRandomBytes(ptr, len);
  if (n < 0) throw Error.fromNegativeErrno(n);
}

export function fillRandomSlice(out: u8[]): void throws Error {
  fillSecureBytes(out.data as usize, out.len as usize);
}

export class Random {
  private state: u64;

  constructor() {
    this.state = 88172645463325252 as u64;
  }

  static fromSeed(seed: u64): Random {
    let r = new Random();
    r.state = seed if seed != (0 as u64) else (88172645463325252 as u64);
    return r;
  }

  static fromSystem(): Random {
    let r = new Random();
    let buf = alloc(8);
    if (fillRandomBytes(buf, 8) == 0) {
      let seed: u64 = 0 as u64;
      unsafe {
        seed = (buf as u64*)[0];
      }
      if (seed != (0 as u64)) r.state = seed;
    }
    return r;
  }

  nextU64(): u64 {
    let x = this.state;
    x = x ^ (x >> (12 as u64));
    x = x ^ (x << (25 as u64));
    x = x ^ (x >> (27 as u64));
    this.state = x;
    return x * (2685821657736338717 as u64);
  }

  nextI32Below(bound: i32): i32 {
    if (bound <= 0) return 0;
    return ((this.nextU64() >> (33 as u64)) % (bound as u64)) as i32;
  }

  nextF64(): f64 {
    return ((this.nextU64() >> (11 as u64)) as f64) / 9007199254740992.0;
  }
}
