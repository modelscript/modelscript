// SPDX-License-Identifier: AGPL-3.0-or-later

function sumInts(count: i32, ...): i32 {
  let ap: VaList = vaStart();
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    total += vaArg(ap, i32);
  }
  vaEnd(ap);
  return total;
}

function sumMixed(n: i32, ...): f64 {
  let ap: VaList = vaStart();
  let acc: f64 = 0.0;
  if (n >= 1) acc += vaArg(ap, i32) as f64;
  if (n >= 2) acc += vaArg(ap, i64) as f64;
  if (n >= 3) acc += vaArg(ap, f64);
  vaEnd(ap);
  return acc;
}

function pickSecondPtr(tag: i32, ...): u8* {
  let ap: VaList = vaStart();
  let _first = vaArg(ap, VaList);
  let second = vaArg(ap, VaList);
  vaEnd(ap);
  return second;
}

function outerVar(n: i32, ...): i32 {
  let ap: VaList = vaStart();
  let a = vaArg(ap, i32);
  let b = vaArg(ap, i32);
  vaEnd(ap);
  return sumInts(n, a, b, 100);
}

export function test_variadics(): i32 {
  if (sumInts(0) != 0) return 1;
  if (sumInts(1, 42) != 42) return 2;
  if (sumInts(4, 10, 20, 30, 40) != 100) return 3;

  let m = sumMixed(3, 5, 10000000000i64, 2.5);
  if (m != 10000000007.5) return 4;

  let p = pickSecondPtr(1, "alpha" as u8*, "beta" as u8*);
  unsafe {
    if (p[0] != 98u8 || p[1] != 101u8 || p[2] != 116u8 || p[3] != 97u8) return 5;
  }

  if (outerVar(3, 7, 8) != 115) return 6;
  return 0;
}
