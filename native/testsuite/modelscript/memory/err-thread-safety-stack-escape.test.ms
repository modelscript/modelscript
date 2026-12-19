// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads
// expect-error: cannot pass Stack/Scratch/Region-allocated value across threadSpawn
struct Payload {
  x: i32;
}

function worker(_arg: usize): void {}

export function main(): i32 {
  let p = Payload { x: 7 };
  return threadSpawn(worker, 0, &p);
}
