// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end test for outward-rounded interval lifting (`enclose`, `encloseSplit`).
import { arenaInit } from "@modelscript/std/mem/arena";
import { Interval, enclose, encloseSplit } from "@modelscript/std/math/autodiff";

function quadIv(x: Interval): Interval {
  // f(x) = x^2 - x on [0, 1] has true range [-0.25, 0]
  return x.square().sub(x);
}

function invIv(x: Interval): Interval {
  return Interval.point(1.0).div(x);
}

function sqrtIv(x: Interval): Interval {
  return x.sqrt();
}

export function test_interval_enclose(): i32 {
  arenaInit(16);

  // 1. Single-box enclosure must validly contain true range [-0.25, 0.0]
  let single = enclose(quadIv, 0.0, 1.0);
  if (!single.isValid()) return 1;
  if (!single.contains(-0.25) || !single.contains(0.0)) return 2;

  // 2. Subdivided enclosure must remain sound AND be tighter than single-box
  let split = encloseSplit(quadIv, 0.0, 1.0, 16);
  if (!split.isValid()) return 3;
  if (!split.contains(-0.25) || !split.contains(0.0)) return 4;
  if (split.width() >= single.width()) return 5;

  // 3. Positive reciprocal enclosure: 1 / [2, 4] = [0.25, 0.5]
  let recip = enclose(invIv, 2.0, 4.0);
  if (!recip.isValid()) return 6;
  if (!recip.contains(0.25) || !recip.contains(0.5)) return 7;

  // 4. Division across zero sets error flag instead of NaN poisoning
  let divZero = enclose(invIv, -1.0, 1.0);
  if (divZero.err == 0) return 8;

  // 5. sqrt on [4, 9] contains [2, 3]
  let sqOk = enclose(sqrtIv, 4.0, 9.0);
  if (!sqOk.isValid()) return 9;
  if (!sqOk.contains(2.0) || !sqOk.contains(3.0)) return 10;

  // 6. sqrt on negative domain sets error flag
  let sqBad = enclose(sqrtIv, -2.0, 4.0);
  if (sqBad.err == 0) return 11;

  return 0;
}
