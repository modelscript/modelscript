// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

function isSorted(a: i32[]): bool {
  return all(a[i] <= a[i + 1] for i in 0..a.len - 1);
}

function hasPairSum(a: i32[], target: i32): bool {
  return any(a[i] + a[j] == target for i in 0..a.len for j in i + 1..a.len);
}

function allPairsOrdered(a: i32[]): bool {
  return all(a[i] <= a[j] for i in 0..a.len for j in i + 1..a.len);
}

function allPositiveFiltered(a: i32[]): bool {
  return all(a[i] > 0 for i in 0..a.len if a[i] != 0);
}

function requireSorted(a: i32[]): i32 {
  require all(a[i] <= a[i + 1] for i in 0..a.len - 1);
  return a.len as i32;
}

export function test_quantifiers_all_any(): i32 {
  let sortedArr = [1, 2, 2, 5, 9];
  let unsortedArr = [1, 5, 2, 9];
  let sorted = sortedArr[0..5];
  let unsorted = unsortedArr[0..4];

  if (!isSorted(sorted)) return 1;
  if (isSorted(unsorted)) return 2;

  if (!hasPairSum(sorted, 7)) return 3;
  if (hasPairSum(sorted, 100)) return 4;

  if (!allPairsOrdered(sorted)) return 5;
  if (allPairsOrdered(unsorted)) return 6;

  let withZeroArr = [0, 3, 0, 7];
  let withNegArr = [0, 3, -1, 7];
  let withZero = withZeroArr[0..4];
  let withNeg = withNegArr[0..4];
  if (!allPositiveFiltered(withZero)) return 7;
  if (allPositiveFiltered(withNeg)) return 8;

  // Direct slice/array iteration
  if (!all(x >= 0 for x in withZero)) return 9;
  if (all(x >= 0 for x in withNeg)) return 10;
  if (!any(x < 0 for x in withNeg)) return 11;
  if (any(x < 0 for x in withZero)) return 12;

  if (requireSorted(sorted) != 5) return 13;
  return 0;
}
