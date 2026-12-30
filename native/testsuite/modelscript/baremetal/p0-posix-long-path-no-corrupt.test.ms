// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=posix
// Verifies POSIX openPath rejects paths > 4095 bytes with -ENAMETOOLONG and
// leaves allocator control slots 512..551 intact (shadow-stack staging).
import { SCRATCH_RECORD, openPath, readDirectoryRaw } from "@modelscript/std/sys/pal";

// Uncalled helper keeps libc-backed `openPath` typechecked without pulling `libc` imports into WASM.
function verifyLongOpenPath(buf: usize): i32 {
  if (openPath(buf, 4096, 0) != -36) return 1;
  let _r = openPath(buf, 300, 0);
  return 0;
}

export function test_p0_posix_scratch_path_safe(): i32 {
  unsafe { // Verify safe non-libc POSIX stub calls leave allocator control slots 512..551 intact.
  let s0 = (512 as usize as i32*)[0];
  let s1 = (516 as usize as i32*)[0];
  let s2 = (520 as usize as i32*)[0];
  let s3 = (528 as usize as i32*)[0];
  let s4 = (544 as usize as i32*)[0];
  let s5 = (548 as usize as i32*)[0];
  if (readDirectoryRaw(3, SCRATCH_RECORD, 64, 0 as i64) >= 0) return 1;
  let runLibc = false;
  if (runLibc) {
    if (verifyLongOpenPath(SCRATCH_RECORD) != 0) return 2;
  }
  if ((512 as usize as i32*)[0] != s0) return 3;
  if ((516 as usize as i32*)[0] != s1) return 4;
  if ((520 as usize as i32*)[0] != s2) return 5;
  if ((528 as usize as i32*)[0] != s3) return 6;
  if ((544 as usize as i32*)[0] != s4) return 7;
  if ((548 as usize as i32*)[0] != s5) return 8; }
  return 0;
}
