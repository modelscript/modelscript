// SPDX-License-Identifier: AGPL-3.0-or-later
// Correctness tests for switch lowering / jump-table dispatch:
// dense 0..9, dense shifted 100..115, dense negative -5..5, and sparse 12-case switch with default.

function denseZeroToNine(x: i32): i32 {
  switch (x) {
    case 0: return 101;
    case 1: return 102;
    case 2: return 104;
    case 3: return 108;
    case 4: return 116;
    case 5: return 132;
    case 6: return 164;
    case 7: return 228;
    case 8: return 356;
    case 9: return 612;
    default: return -77;
  }
}

function denseShifted(x: i32): i32 {
  switch (x) {
    case 100: return 1000;
    case 101: return 1001;
    case 102: return 1004;
    case 103: return 1009;
    case 104: return 1016;
    case 105: return 1025;
    case 106: return 1036;
    case 107: return 1049;
    case 108: return 1064;
    case 109: return 1081;
    case 110: return 1100;
    case 111: return 1121;
    case 112: return 1144;
    case 113: return 1169;
    case 114: return 1196;
    case 115: return 1225;
    default: return -88;
  }
}

function denseNegative(x: i32): i32 {
  switch (x) {
    case -5: return 50;
    case -4: return 40;
    case -3: return 30;
    case -2: return 20;
    case -1: return 10;
    case 0: return 0;
    case 1: return -10;
    case 2: return -20;
    case 3: return -30;
    case 4: return -40;
    case 5: return -50;
    default: return 999;
  }
}

function sparseTwelve(x: i32): i32 {
  switch (x) {
    case -1000: return 1;
    case -17: return 2;
    case 0: return 3;
    case 5: return 4;
    case 42: return 5;
    case 127: return 6;
    case 256: return 7;
    case 1024: return 8;
    case 4096: return 9;
    case 32767: return 10;
    case 100000: return 11;
    case 1000003: return 12;
    default: return -1;
  }
}

export function test_switch_dense_0_9(): i32 {
  if (denseZeroToNine(-1) != -77) return 1;
  if (denseZeroToNine(0) != 101) return 2;
  if (denseZeroToNine(1) != 102) return 3;
  if (denseZeroToNine(2) != 104) return 4;
  if (denseZeroToNine(3) != 108) return 5;
  if (denseZeroToNine(4) != 116) return 6;
  if (denseZeroToNine(5) != 132) return 7;
  if (denseZeroToNine(6) != 164) return 8;
  if (denseZeroToNine(7) != 228) return 9;
  if (denseZeroToNine(8) != 356) return 10;
  if (denseZeroToNine(9) != 612) return 11;
  if (denseZeroToNine(10) != -77) return 12;
  return 0;
}

export function test_switch_dense_shifted(): i32 {
  if (denseShifted(99) != -88) return 1;
  for (let i = 0; i <= 15; i += 1) {
    let got = denseShifted(100 + i);
    let want = 1000 + i * i;
    if (got != want) return i + 2;
  }
  if (denseShifted(116) != -88) return 18;
  return 0;
}

export function test_switch_dense_negative(): i32 {
  if (denseNegative(-6) != 999) return 1;
  for (let k = -5; k <= 5; k += 1) {
    if (denseNegative(k) != k * -10) return k + 10;
  }
  if (denseNegative(6) != 999) return 20;
  return 0;
}

export function test_switch_sparse_12(): i32 {
  if (sparseTwelve(-1000) != 1) return 1;
  if (sparseTwelve(-17) != 2) return 2;
  if (sparseTwelve(0) != 3) return 3;
  if (sparseTwelve(5) != 4) return 4;
  if (sparseTwelve(42) != 5) return 5;
  if (sparseTwelve(127) != 6) return 6;
  if (sparseTwelve(256) != 7) return 7;
  if (sparseTwelve(1024) != 8) return 8;
  if (sparseTwelve(4096) != 9) return 9;
  if (sparseTwelve(32767) != 10) return 10;
  if (sparseTwelve(100000) != 11) return 11;
  if (sparseTwelve(1000003) != 12) return 12;
  if (sparseTwelve(-999) != -1) return 13;
  if (sparseTwelve(1) != -1) return 14;
  if (sparseTwelve(999999) != -1) return 15;
  return 0;
}
