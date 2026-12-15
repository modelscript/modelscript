// SPDX-License-Identifier: AGPL-3.0-or-later
// Full Linux ABI test binary (standard Linux ELF64):
//   writev, openat/fstat/lseek/read/close, ioctl(TIOCGWINSZ), clock_gettime, getrandom, getcwd,
//   per-process FD isolation across fork(), lazy demand-paged mmap (#PF), and fork()+execve().
import { alloc, arenaInit } from "../stage0/arena";
import {
  LINUX_SYS_CLOCK_GETTIME,
  LINUX_SYS_CLOSE,
  LINUX_SYS_EXECVE,
  LINUX_SYS_EXIT_GROUP,
  LINUX_SYS_FORK,
  LINUX_SYS_FSTAT,
  LINUX_SYS_GETCWD,
  LINUX_SYS_GETRANDOM,
  LINUX_SYS_IOCTL,
  LINUX_SYS_LSEEK,
  LINUX_SYS_MMAP,
  LINUX_SYS_OPENAT,
  LINUX_SYS_PIPE2,
  LINUX_SYS_READ,
  LINUX_SYS_WAIT4,
  LINUX_SYS_WRITE,
  LINUX_SYS_WRITEV,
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

  // 1. writev(1, ...)
  let iov: usize = alloc(32);
  let s1: ptr<u8> = "WRITEV-" as ptr<u8>;
  let s2: ptr<u8> = "OK\n" as ptr<u8>;
  store<i64>(iov + 0, s1 as usize as i64); store<i64>(iov + 8, 7 as i64);
  store<i64>(iov + 16, s2 as usize as i64); store<i64>(iov + 24, 3 as i64);
  if (syscall(LINUX_SYS_WRITEV, 1 as i64, iov as i64, 2 as i64) != (10 as i64)) return 10;

  // 2. openat + fstat + lseek + read + close
  let fd: i64 = syscall(LINUX_SYS_OPENAT, -100 as i64, "hello.txt" as ptr<u8> as i64, 0 as i64);
  if (fd < (3 as i64)) return 11;
  let stBuf: usize = alloc(144);
  if (syscall(LINUX_SYS_FSTAT, fd, stBuf as i64) != (0 as i64)) return 12;
  if (load<i64>(stBuf + 48) != (13 as i64)) return 13; // "MSX-FAT32-OK\n"
  if (syscall(LINUX_SYS_LSEEK, fd, 4 as i64, 0 as i64) != (4 as i64)) return 14;
  let rBuf: usize = alloc(32);
  if (syscall(LINUX_SYS_READ, fd, rBuf as i64, 5 as i64) != (5 as i64)) return 15;
  store<u8>(rBuf + 5, 0 as u8);
  if (!cstrEq(rBuf, "FAT32" as ptr<u8>)) return 16;
  syscall(LINUX_SYS_CLOSE, fd);

  // 3. ioctl(TIOCGWINSZ), clock_gettime, getrandom, getcwd
  let ws: usize = alloc(16);
  if (syscall(LINUX_SYS_IOCTL, 1 as i64, 0x5413 as i64, ws as i64) != (0 as i64)) return 17;
  if (load<u8>(ws + 0) != (24 as u8) || load<u8>(ws + 2) != (80 as u8)) return 18;
  let ts: usize = alloc(16);
  if (syscall(LINUX_SYS_CLOCK_GETTIME, 1 as i64, ts as i64) != (0 as i64)) return 19;
  let rnd: usize = alloc(16);
  if (syscall(LINUX_SYS_GETRANDOM, rnd as i64, 8 as i64, 0 as i64) != (8 as i64)) return 20;
  let cwd: usize = alloc(16);
  if (syscall(LINUX_SYS_GETCWD, cwd as i64, 16 as i64) != (cwd as i64)) return 21;
  if (!cstrEq(cwd, "/" as ptr<u8>)) return 22;

  // 4. Lazy demand-paged mmap (#PF vector 14)
  let mm: i64 = syscall(LINUX_SYS_MMAP, 0 as i64, 65536 as i64, 3 as i64, 0x22 as i64, -1 as i64, 0 as i64);
  if (mm <= (0 as i64)) return 23;
  store<i64>((mm as usize) + (8192 as usize), 0x123456789ABCDEF0 as i64);
  if (load<i64>((mm as usize) + (8192 as usize)) != (0x123456789ABCDEF0 as i64)) return 24;

  // 5. Per-process FD isolation across fork() (both child & parent close unused ends!)
  let fds: usize = alloc(16);
  if (syscall(LINUX_SYS_PIPE2, fds as i64, 0 as i64) != (0 as i64)) return 25;
  let rFd: i64 = load<i32>(fds + 0) as i64;
  let wFd: i64 = load<i32>(fds + 4) as i64;
  let pid1: i64 = syscall(LINUX_SYS_FORK);
  if (pid1 < (0 as i64)) return 26;
  if (pid1 == (0 as i64)) {
    syscall(LINUX_SYS_CLOSE, rFd); // must NOT close parent's rFd!
    let msg: ptr<u8> = "FD-ISOLATED" as ptr<u8>;
    syscall(LINUX_SYS_WRITE, wFd, msg as usize as i64, 11 as i64);
    syscall(LINUX_SYS_CLOSE, wFd);
    syscall(LINUX_SYS_EXIT_GROUP, 33 as i64);
    return 99;
  }
  syscall(LINUX_SYS_CLOSE, wFd);
  let st1: usize = alloc(8);
  if (syscall(LINUX_SYS_WAIT4, pid1, st1 as i64, 0 as i64, 0 as i64) != pid1) return 27;
  if (((load<i32>(st1) >> 8) & 0xFF) != 33) return 28;
  let pBuf: usize = alloc(32);
  if (syscall(LINUX_SYS_READ, rFd, pBuf as i64, 11 as i64) != (11 as i64)) return 29;
  syscall(LINUX_SYS_CLOSE, rFd);
  store<u8>(pBuf + 11, 0 as u8);
  if (!cstrEq(pBuf, "FD-ISOLATED" as ptr<u8>)) return 30;

  // 6. fork() + execve("CHILD.ELF") -> child exits 77
  let pid2: i64 = syscall(LINUX_SYS_FORK);
  if (pid2 < (0 as i64)) return 31;
  if (pid2 == (0 as i64)) {
    syscall(LINUX_SYS_EXECVE, "CHILD.ELF" as ptr<u8> as i64, 0 as i64, 0 as i64);
    syscall(LINUX_SYS_EXIT_GROUP, 98 as i64);
    return 98;
  }
  let st2: usize = alloc(8);
  if (syscall(LINUX_SYS_WAIT4, pid2, st2 as i64, 0 as i64, 0 as i64) != pid2) return 32;
  if (((load<i32>(st2) >> 8) & 0xFF) != 77) return 33;

  host_print("LINUX-FULL-USER OK\n" as ptr<u8> as usize, 19);
  return 0;
}
