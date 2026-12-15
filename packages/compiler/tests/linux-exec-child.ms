// SPDX-License-Identifier: AGPL-3.0-or-later
// Child ELF64 binary executed via execve("CHILD.ELF") on MSX Linux-compat kernel.
import { alloc, arenaInit } from "../stage0/arena";
import { LINUX_SYS_EXIT_GROUP, LINUX_SYS_WRITEV } from "../std/sys/posix/linux_abi";

export fn main(): i32 {
  arenaInit(2);
  let s: ptr<u8> = "EXECVE-CHILD OK\n" as ptr<u8>;
  let iov: usize = alloc(32);
  store<i64>(iov + 0, s as usize as i64);
  store<i64>(iov + 8, 16 as i64);
  syscall(LINUX_SYS_WRITEV, 1 as i64, iov as i64, 1 as i64);
  syscall(LINUX_SYS_EXIT_GROUP, 77 as i64);
  return 0;
}
