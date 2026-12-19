// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads
// expect-error: unsynchronized write to global 'gSharedCount' from concurrent thread; use Atomic<T> or Locked<T>
let gSharedCount: i32 = 0;

function worker(_arg: usize): void {
  gSharedCount = gSharedCount + 1;
}

export function main(): i32 {
  return threadSpawn(worker, 0, 0 as usize);
}
