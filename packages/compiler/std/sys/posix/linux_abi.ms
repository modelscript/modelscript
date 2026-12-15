// SPDX-License-Identifier: AGPL-3.0-or-later
// Linux x86-64 Syscall ABI constants & utsname/stat helpers.

export const LINUX_SYS_READ: i64 = 0;
export const LINUX_SYS_WRITE: i64 = 1;
export const LINUX_SYS_OPEN: i64 = 2;
export const LINUX_SYS_CLOSE: i64 = 3;
export const LINUX_SYS_FSTAT: i64 = 5;
export const LINUX_SYS_LSEEK: i64 = 8;
export const LINUX_SYS_MMAP: i64 = 9;
export const LINUX_SYS_MPROTECT: i64 = 10;
export const LINUX_SYS_MUNMAP: i64 = 11;
export const LINUX_SYS_BRK: i64 = 12;
export const LINUX_SYS_RT_SIGACTION: i64 = 13;
export const LINUX_SYS_RT_SIGPROCMASK: i64 = 14;
export const LINUX_SYS_IOCTL: i64 = 16;
export const LINUX_SYS_WRITEV: i64 = 20;
export const LINUX_SYS_ACCESS: i64 = 21;
export const LINUX_SYS_PIPE: i64 = 22;
export const LINUX_SYS_DUP2: i64 = 33;
export const LINUX_SYS_GETPID: i64 = 39;
export const LINUX_SYS_FORK: i64 = 57;
export const LINUX_SYS_EXECVE: i64 = 59;
export const LINUX_SYS_EXIT: i64 = 60;
export const LINUX_SYS_WAIT4: i64 = 61;
export const LINUX_SYS_UNAME: i64 = 63;
export const LINUX_SYS_GETCWD: i64 = 79;
export const LINUX_SYS_CHDIR: i64 = 80;
export const LINUX_SYS_GETPPID: i64 = 110;
export const LINUX_SYS_ARCH_PRCTL: i64 = 158;
export const LINUX_SYS_GETDENTS64: i64 = 217;
export const LINUX_SYS_SET_TID_ADDRESS: i64 = 218;
export const LINUX_SYS_CLOCK_GETTIME: i64 = 228;
export const LINUX_SYS_EXIT_GROUP: i64 = 231;
export const LINUX_SYS_OPENAT: i64 = 257;
export const LINUX_SYS_NEWFSTATAT: i64 = 262;
export const LINUX_SYS_FACCESSAT: i64 = 269;
export const LINUX_SYS_PIPE2: i64 = 293;
export const LINUX_SYS_GETRANDOM: i64 = 318;

export const ARCH_SET_FS: i64 = 0x1002;
export const ARCH_GET_FS: i64 = 0x1003;

function writeField65(dst: usize, s: ptr<u8>): void {
  for (let i: i32 = 0; i < 65; i++) store<u8>(dst + (i as usize), 0 as u8);
  let p: usize = s as usize;
  let i: i32 = 0;
  while (i < 64) {
    let ch: u8 = load<u8>(p + (i as usize));
    if (ch == (0 as u8)) break;
    store<u8>(dst + (i as usize), ch);
    i += 1;
  }
}

export function linuxWriteUtsname(buf: usize): i32 {
  if (buf == 0) return -14; // -EFAULT
  writeField65(buf + 0, "Linux" as ptr<u8>);
  writeField65(buf + 65, "modelscript" as ptr<u8>);
  writeField65(buf + 130, "6.1.0-msx" as ptr<u8>);
  writeField65(buf + 195, "#1 SMP" as ptr<u8>);
  writeField65(buf + 260, "x86_64" as ptr<u8>);
  writeField65(buf + 325, "(none)" as ptr<u8>);
  return 0;
}
