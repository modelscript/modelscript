// SPDX-License-Identifier: AGPL-3.0-or-later
// Clocks (`@modelscript/std/sys/time`): monotonic `Instant`s and wall-clock Unix time.
import { Error } from "@modelscript/std/core/error";
import { Eq, Ord, Sub } from "@modelscript/std/core/ops";
import { monotonicNanoseconds, realtimeNanoseconds } from "@modelscript/std/sys/pal/wasi-time";

export struct Instant implements Eq<Instant>, Ord<Instant>, Sub<Instant, i64> {
  nanoseconds: i64;

  new(nanoseconds: i64): Instant {
    this.nanoseconds = nanoseconds;
  }

  equals(other: Instant): bool {
    return this.nanoseconds == other.nanoseconds;
  }

  compare(other: Instant): i32 {
    if (this.nanoseconds < other.nanoseconds) return -1;
    if (this.nanoseconds > other.nanoseconds) return 1;
    return 0;
  }

  sub(other: Instant): i64 {
    return this.nanoseconds - other.nanoseconds;
  }

  static now(): Instant throws Error {
    let t = monotonicNanoseconds();
    if (t < (0 as i64)) throw Error.fromErrno(-t as i32);
    return Instant.new(t);
  }

  static fromNanoseconds(nanoseconds: i64): Instant {
    return Instant.new(nanoseconds);
  }

  since(earlier: Instant): i64 {
    return this.nanoseconds - earlier.nanoseconds;
  }

  elapsedNanoseconds(): i64 {
    let t = monotonicNanoseconds();
    if (t < (0 as i64)) return 0 as i64;
    return t - this.nanoseconds;
  }

  elapsedSeconds(): f64 {
    return (this.elapsedNanoseconds() as f64) / 1000000000.0;
  }
}

export function monotonicNowNs(): u64 {
  let t = monotonicNanoseconds();
  if (t < (0 as i64)) return 0 as u64;
  return t as u64;
}

export function monotonicNowMs(): u64 {
  return monotonicNowNs() / (1000000 as u64);
}

export function unixTimeNanoseconds(): i64 throws Error {
  let t = realtimeNanoseconds();
  if (t < (0 as i64)) throw Error.fromErrno(-t as i32);
  return t;
}

export function unixTimeSeconds(): i64 throws Error {
  let t = unixTimeNanoseconds();
  return t / (1000000000 as i64);
}
