// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot differentiate through opaque '@external' function 'blackBoxSensor'
// Tests that AD intrinsics emit a compile-time diagnostic when differentiating
// through an opaque `@external` function lacking a custom derivative rule.
import { arenaInit } from "@modelscript/std/mem/arena";

@external("env", "black_box_sensor")
function blackBoxSensor(x: f64): f64;

function grad(f: (f64) => f64, x: f64): f64 {
  return f(x);
}

export function test_opaque_extern_ad_diag(): i32 {
  arenaInit(4);
  let _ = grad(blackBoxSensor, 1.0);
  return 0;
}
