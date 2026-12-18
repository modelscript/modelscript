// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic in-place sorting, reversing, and binary search over contiguous buffers (`T*`).

// In-place insertion sort for small ranges [lo, hi] (inclusive).
function insertionSort<T>(data: T*, lo: isize, hi: isize): void {
  let i = lo + 1;
  while (i <= hi) {
    let key = data[i];
    let j = i - 1;
    while (j >= lo && data[j] > key) {
      data[j + 1] = data[j];
      j -= 1;
    }
    data[j + 1] = key;
    i += 1;
  }
}

function quickSortRange<T>(data: T*, lo: isize, hi: isize): void {
  if (hi - lo <= 16) {
    insertionSort<T>(data, lo, hi);
    return;
  }
  let mid = lo + ((hi - lo) >> 1);
  let pivot = data[mid];
  let i = lo;
  let j = hi;
  while (i <= j) {
    while (data[i] < pivot) i += 1;
    while (data[j] > pivot) j -= 1;
    if (i <= j) {
      let tmp = data[i];
      data[i] = data[j];
      data[j] = tmp;
      i += 1;
      j -= 1;
    }
  }
  if (lo < j) quickSortRange<T>(data, lo, j);
  if (i < hi) quickSortRange<T>(data, i, hi);
}

// Sorts `len` elements in `data` in ascending order (in-place).
export function sortSlice<T>(data: T*, len: isize): void {
  if (len <= 1) return;
  quickSortRange<T>(data, 0, len - 1);
}

// In-place insertion sort with custom comparator for small ranges [lo, hi] (inclusive).
function insertionSortBy<T>(data: T*, lo: isize, hi: isize, cmp: (T, T) => i32): void {
  let i = lo + 1;
  while (i <= hi) {
    let key = data[i];
    let j = i - 1;
    while (j >= lo) {
      if (cmp(data[j], key) <= 0) break;
      data[j + 1] = data[j];
      j -= 1;
    }
    data[j + 1] = key;
    i += 1;
  }
}

function quickSortByRange<T>(data: T*, lo: isize, hi: isize, cmp: (T, T) => i32): void {
  if (hi - lo <= 16) {
    insertionSortBy<T>(data, lo, hi, cmp);
    return;
  }
  let mid = lo + ((hi - lo) >> 1);
  let pivot = data[mid];
  let i = lo;
  let j = hi;
  while (i <= j) {
    while (cmp(data[i], pivot) < 0) i += 1;
    while (cmp(data[j], pivot) > 0) j -= 1;
    if (i <= j) {
      let tmp = data[i];
      data[i] = data[j];
      data[j] = tmp;
      i += 1;
      j -= 1;
    }
  }
  if (lo < j) quickSortByRange<T>(data, lo, j, cmp);
  if (i < hi) quickSortByRange<T>(data, i, hi, cmp);
}

// Sorts `len` elements in `data` in-place using comparator `cmp(a, b)` (< 0 if a < b).
export function sortBy<T>(data: T*, len: isize, cmp: (T, T) => i32): void {
  if (len <= 1) return;
  quickSortByRange<T>(data, 0, len - 1, cmp);
}

// Reverses `len` elements in `data` in-place.
export function reverseSlice<T>(data: T*, len: isize): void {
  let i: isize = 0;
  let j: isize = len - 1;
  while (i < j) {
    let tmp = data[i];
    data[i] = data[j];
    data[j] = tmp;
    i += 1;
    j -= 1;
  }
}

// Binary search in a sorted buffer; returns matching index or -1.
export function binarySearch<T>(data: T*, len: isize, target: T): isize {
  let lo: isize = 0;
  let hi: isize = len - 1;
  while (lo <= hi) {
    let mid = lo + ((hi - lo) >> 1);
    let v = data[mid];
    if (v == target) return mid;
    if (v < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}
