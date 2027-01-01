// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-native-only
// Scoped `cpp:"..."` interop fixture test.
// Generate bindings first:
//   node tools/cpp-bridge/bridge.mjs --header testsuite/modelscript/c-parity/cpp-interop-fixture.hpp
import { Counter, Vec3d, add_f64_f64, add_i32_i32, vecDot } from cpp:"./cpp-interop-fixture.hpp";

export function test_cpp_interop(): i32 {
  if (add_i32_i32(19, 23) != 42) return 1;
  if (add_f64_f64(1.5, 2.75) != 4.25) return 2;

  let a = Vec3d.create_f64_f64_f64(1.0, 2.0, 3.0);
  let b = Vec3d.create_f64_f64_f64(4.0, 5.0, 6.0);
  if (a.dot(b) != 32.0) return 3;
  if (vecDot(a, b) != 32.0) return 4;
  if (a.lengthSq() != 14.0) return 5;

  let s = a.scaled(3.0);
  if (s.get_x() != 3.0 || s.get_y() != 6.0 || s.get_z() != 9.0) return 6;
  s.dispose();

  let zero = Vec3d.origin();
  if (zero.lengthSq() != 0.0) return 7;
  zero.dispose();

  b.dispose();
  a.dispose();

  let ctr = Counter.create(10);
  ctr.inc(32);
  if (ctr.get() != 42) return 8;
  ctr.reset();
  if (ctr.get() != 0) return 9;
  ctr.dispose();

  return 0;
}
