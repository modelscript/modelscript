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

function maxSortDepth(len: isize): i32 {
  let d = 0;
  let n = len;
  while (n > 1) {
    n = n >> 1;
    d += 1;
  }
  return d * 2;
}

function siftDown<T>(data: T*, lo: isize, start: isize, end: isize): void {
  let root = start;
  while (true) {
    let child = root * 2 + 1;
    if (child > end) break;
    let swapIdx = root;
    if (data[lo + swapIdx] < data[lo + child]) swapIdx = child;
    if (child + 1 <= end && data[lo + swapIdx] < data[lo + child + 1]) swapIdx = child + 1;
    if (swapIdx == root) break;
    let tmp = data[lo + root];
    data[lo + root] = data[lo + swapIdx];
    data[lo + swapIdx] = tmp;
    root = swapIdx;
  }
}

function heapSortRange<T>(data: T*, lo: isize, hi: isize): void {
  let count = hi - lo + 1;
  if (count <= 1) return;
  let start = (count - 2) >> 1;
  while (start >= 0) {
    siftDown<T>(data, lo, start, count - 1);
    start -= 1;
  }
  let end = count - 1;
  while (end > 0) {
    let tmp = data[lo + end];
    data[lo + end] = data[lo];
    data[lo] = tmp;
    end -= 1;
    siftDown<T>(data, lo, 0, end);
  }
}

function quickSortRange<T>(data: T*, loIn: isize, hiIn: isize, depthLimit: i32): void {
  let lo = loIn;
  let hi = hiIn;
  let depth = depthLimit;
  while (hi - lo > 16) {
    if (depth <= 0) {
      heapSortRange<T>(data, lo, hi);
      return;
    }
    depth -= 1;
    let mid = lo + ((hi - lo) >> 1);
    let pivot = data[mid];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (i <= hi && data[i] < pivot) i += 1;
      while (j >= lo && data[j] > pivot) j -= 1;
      if (i <= j) {
        let tmp = data[i];
        data[i] = data[j];
        data[j] = tmp;
        i += 1;
        j -= 1;
      }
    }
    if (j - lo < hi - i) {
      if (lo < j) quickSortRange<T>(data, lo, j, depth);
      lo = i;
    } else {
      if (i < hi) quickSortRange<T>(data, i, hi, depth);
      hi = j;
    }
  }
  if (lo < hi) insertionSort<T>(data, lo, hi);
}

// Sorts `len` elements in `data` in ascending order (in-place).
export function sortSlice<T>(data: T*, len: isize): void {
  if (len <= 1) return;
  quickSortRange<T>(data, 0, len - 1, maxSortDepth(len));
}

// Sorts a fat slice `items` in ascending order (in-place).
export function sort<T>(items: T[]): void {
  sortSlice<T>(items.data, items.len);
}

// In-place insertion sort with custom comparator for small ranges [lo, hi] (inclusive).
function insertionSortBy<T>(data: T*, lo: isize, hi: isize, cmp: (T, T) => i32): void rethrows {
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

function siftDownBy<T>(data: T*, lo: isize, start: isize, end: isize, cmp: (T, T) => i32): void rethrows {
  let root = start;
  while (true) {
    let child = root * 2 + 1;
    if (child > end) break;
    let swapIdx = root;
    if (cmp(data[lo + swapIdx], data[lo + child]) < 0) swapIdx = child;
    if (child + 1 <= end && cmp(data[lo + swapIdx], data[lo + child + 1]) < 0) swapIdx = child + 1;
    if (swapIdx == root) break;
    let tmp = data[lo + root];
    data[lo + root] = data[lo + swapIdx];
    data[lo + swapIdx] = tmp;
    root = swapIdx;
  }
}

function heapSortByRange<T>(data: T*, lo: isize, hi: isize, cmp: (T, T) => i32): void rethrows {
  let count = hi - lo + 1;
  if (count <= 1) return;
  let start = (count - 2) >> 1;
  while (start >= 0) {
    siftDownBy<T>(data, lo, start, count - 1, cmp);
    start -= 1;
  }
  let end = count - 1;
  while (end > 0) {
    let tmp = data[lo + end];
    data[lo + end] = data[lo];
    data[lo] = tmp;
    end -= 1;
    siftDownBy<T>(data, lo, 0, end, cmp);
  }
}

function quickSortByRange<T>(data: T*, loIn: isize, hiIn: isize, depthLimit: i32, cmp: (T, T) => i32): void rethrows {
  let lo = loIn;
  let hi = hiIn;
  let depth = depthLimit;
  while (hi - lo > 16) {
    if (depth <= 0) {
      heapSortByRange<T>(data, lo, hi, cmp);
      return;
    }
    depth -= 1;
    let mid = lo + ((hi - lo) >> 1);
    let pivot = data[mid];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (i <= hi && cmp(data[i], pivot) < 0) i += 1;
      while (j >= lo && cmp(data[j], pivot) > 0) j -= 1;
      if (i <= j) {
        let tmp = data[i];
        data[i] = data[j];
        data[j] = tmp;
        i += 1;
        j -= 1;
      }
    }
    if (j - lo < hi - i) {
      if (lo < j) quickSortByRange<T>(data, lo, j, depth, cmp);
      lo = i;
    } else {
      if (i < hi) quickSortByRange<T>(data, i, hi, depth, cmp);
      hi = j;
    }
  }
  if (lo < hi) insertionSortBy<T>(data, lo, hi, cmp);
}

// Sorts `len` elements in `data` in-place using comparator `cmp(a, b)` (< 0 if a < b).
export function sortBy<T>(data: T*, len: isize, cmp: (T, T) => i32): void rethrows {
  if (len <= 1) return;
  quickSortByRange<T>(data, 0, len - 1, maxSortDepth(len), cmp);
}

// Sorts a fat slice `items` in-place using comparator `cmp(a, b)` (< 0 if a < b).
export function sortSliceBy<T>(items: T[], cmp: (T, T) => i32): void rethrows {
  sortBy<T>(items.data, items.len, cmp);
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

// Reverses a fat slice `items` in-place.
export function reverse<T>(items: T[]): void {
  reverseSlice<T>(items.data, items.len);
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

// Binary search in a sorted fat slice; returns matching index or -1.
export function binarySearchSlice<T>(items: T[], target: T): isize {
  return binarySearch<T>(items.data, items.len, target);
}
