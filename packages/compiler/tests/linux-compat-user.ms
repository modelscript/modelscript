// SPDX-License-Identifier: AGPL-3.0-or-later
// Real Linux ELF64 userland program (compiled WITHOUT --userland, using Linux _start SYS_mmap 8GB)
// testing Linux ABI compatibility: uname, brk, arch_prctl, pipe, fork, wait4, exit_group.
import { alloc, arenaInit } from "../stage0/arena";
import {
  ARCH_SET_FS,
  LINUX_SYS_ARCH_PRCTL,
  LINUX_SYS_BRK,
  LINUX_SYS_CLOSE,
  LINUX_SYS_EXIT_GROUP,
  LINUX_SYS_FORK,
  LINUX_SYS_GETPID,
  LINUX_SYS_PIPE,
  LINUX_SYS_READ,
  LINUX_SYS_SET_TID_ADDRESS,
  LINUX_SYS_UNAME,
  LINUX_SYS_WAIT4,
  LINUX_SYS_WRITE,
} from "../std/sys/posix/linux_abi";

function cstrEq(a: usize, b: ptr<u8>): bool {
  let bp: usize = b as usize;
  let i: i32 = 0;
  while (true) {
    let ca: u8 = load<u8>(a + (i as usize));
    let cb: u8 = load<u8>(bp + (i as usize));
    if (ca != cb) return false;
    if (ca == (0 as u8)) return true;
    i += 1;
  }
  return false;
}

export fn main(): i32 {
  arenaInit(4);

  // 1. uname() -> "Linux" / "x86_64"
  let uts: usize = alloc(512);
  if (syscall(LINUX_SYS_UNAME, uts as i64) != (0 as i64)) return 10;
  if (!cstrEq(uts + 0, "Linux" as ptr<u8>)) return 11;
  if (!cstrEq(uts + 260, "x86_64" as ptr<u8>)) return 12;

  // 2. brk(0) + brk(cur + 4096)
  let b0: i64 = syscall(LINUX_SYS_BRK, 0 as i64);
  if (b0 <= (0 as i64)) return 13;
  let b1: i64 = syscall(LINUX_SYS_BRK, b0 + (4096 as i64));
  if (b1 < b0 + (4096 as i64)) return 14;
  store<i64>(b0 as usize, 0x1122334455667788 as i64);
  if (load<i64>(b0 as usize) != (0x1122334455667788 as i64)) return 15;

  // 3. arch_prctl(ARCH_SET_FS, tlsBuf) + set_tid_address
  let tlsBuf: usize = alloc(64);
  store<i64>(tlsBuf, 0xCAFEBABE as i64);
  if (syscall(LINUX_SYS_ARCH_PRCTL, ARCH_SET_FS, tlsBuf as i64) != (0 as i64)) return 16;
  let tidPtr: usize = alloc(8);
  let myPid: i64 = syscall(LINUX_SYS_GETPID);
  if (syscall(LINUX_SYS_SET_TID_ADDRESS, tidPtr as i64) != myPid) return 17;

  // 4. pipe() + fork() + wait4() + exit_group()
  let fds: usize = alloc(16);
  if (syscall(LINUX_SYS_PIPE, fds as i64) != (0 as i64)) return 18;
  let rFd: i64 = load<i32>(fds + 0) as i64;
  let wFd: i64 = load<i32>(fds + 4) as i64;

  let pid: i64 = syscall(LINUX_SYS_FORK);
  if (pid < (0 as i64)) return 19;

  if (pid == (0 as i64)) {
    // Child process
    let msg: usize = alloc(32);
    let s: ptr<u8> = "CHILD-FORK-OK" as ptr<u8>;
    for (let i: i32 = 0; i < 13; i++) store<u8>(msg + (i as usize), load<u8>((s as usize) + (i as usize)));
    syscall(LINUX_SYS_WRITE, wFd, msg as i64, 13 as i64);
    syscall(LINUX_SYS_CLOSE, wFd);
    syscall(LINUX_SYS_EXIT_GROUP, 42 as i64);
    return 99;
  }

  // Parent process
  let statusPtr: usize = alloc(8);
  store<i32>(statusPtr, 0);
  let wpid: i64 = syscall(LINUX_SYS_WAIT4, pid, statusPtr as i64, 0 as i64, 0 as i64);
  if (wpid != pid) return 20;
  let status: i32 = load<i32>(statusPtr);
  if (((status >> 8) & 0xFF) != 42) return 21;

  let rBuf: usize = alloc(32);
  let n: i64 = syscall(LINUX_SYS_READ, rFd, rBuf as i64, 13 as i64);
  syscall(LINUX_SYS_CLOSE, rFd);
  if (n != (13 as i64)) return 22;
  store<u8>(rBuf + 13, 0 as u8);
  if (!cstrEq(rBuf, "CHILD-FORK-OK" as ptr<u8>)) return 23;

  host_print("LINUX-COMPAT-USER OK\n" as ptr<u8> as usize, 21);
  return 0;
}
