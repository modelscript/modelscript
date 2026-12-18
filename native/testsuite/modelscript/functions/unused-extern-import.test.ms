// SPDX-License-Identifier: AGPL-3.0-or-later
// An unused `declare` function is not a wasm import (the test host has no `clock_time_get`).
@external("wasi_snapshot_preview1", "clock_time_get")
declare function clockTimeGet(id: i32, precision: i64, out: usize): i32;
export function test_unused_extern(): i32 { return 0; }
