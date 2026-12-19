// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --shared-memory
// expect-error: is not 'Send' under '--shared-memory'
struct NonSend {
  raw: u8*;
}

function worker(_arg: usize): void {}

export function main(): i32 {
  let bad = NonSend { raw: 0 as u8* };
  return threadSpawn(worker, 0, bad);
}
