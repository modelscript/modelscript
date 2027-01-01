// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI Preview 1 PAL capability: anonymous shared-memory IPC regions (unsupported on WASI-P1).

const ERR_ENOSYS: i32 = 38;

export function shmAlloc(_size: i32): i32 {
  return -ERR_ENOSYS;
}

export function shmWrite(_id: i32, _off: i32, _srcPtr: usize, _len: i32): i32 {
  return -ERR_ENOSYS;
}

export function shmRead(_id: i32, _off: i32, _dstPtr: usize, _len: i32): i32 {
  return -ERR_ENOSYS;
}

export function shmClose(_id: i32): i32 {
  return -ERR_ENOSYS;
}
