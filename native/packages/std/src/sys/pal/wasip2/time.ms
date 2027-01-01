// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI Preview 2 PAL capability: clocks (`wasi:clocks/monotonic-clock@0.2.0`, `wall-clock@0.2.0`).

@external("wasi:clocks/monotonic-clock@0.2.0", "now")
declare function wasip2ClockMonotonicNow(): i64;

@external("wasi:clocks/wall-clock@0.2.0", "now")
declare function wasip2ClockWallNow(outResult: usize): void;

export function monotonicNanoseconds(): i64 {
  unsafe {
    return wasip2ClockMonotonicNow();
  }
}

export function realtimeNanoseconds(): i64 {
  unsafe {
    // Canonical ABI `datetime { seconds: u64 @0, nanoseconds: u32 @8 }`.
    let rec = __stackAlloc(16);
    wasip2ClockWallNow(rec);
    let secs = (rec as i64*)[0];
    let nanos = ((rec + 8) as u32*)[0] as i64;
    return secs * (1000000000 as i64) + nanos;
  }
}
