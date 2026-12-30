// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI PAL capability: clocks. Import only from programs that need time (adds the `clock_time_get` host import).
import { SCRATCH_WIDE } from "@modelscript/std/sys/pal";

@external("wasi_snapshot_preview1", "clock_time_get")
@alloc(NoRetain)
declare function wasiClockTimeGet(clockId: i32, precision: i64, outPtr: usize): i32;

// Nanoseconds from an arbitrary fixed origin; never goes backwards. Returns `-errno` on failure.
export function monotonicNanoseconds(): i64 {
  unsafe {
    let outAddr = __stackAlloc(8);
    let err = wasiClockTimeGet(1, 1 as i64, outAddr);
    if (err != 0) return -(err as i64);
    return (outAddr as i64*)[0];
  }
}

// Nanoseconds since the Unix epoch (wall clock). Returns `-errno` on failure.
export function realtimeNanoseconds(): i64 {
  unsafe {
    let outAddr = __stackAlloc(8);
    let err = wasiClockTimeGet(0, 1 as i64, outAddr);
    if (err != 0) return -(err as i64);
    return (outAddr as i64*)[0];
  }
}
