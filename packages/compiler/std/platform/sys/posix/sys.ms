// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimalist POSIX userland syscall wrappers for x86-64 (MSX --userland).

export const SYS_READ: i64 = 0;
export const SYS_WRITE: i64 = 1;
export const SYS_OPEN: i64 = 2;
export const SYS_CLOSE: i64 = 3;
export const SYS_PIPE: i64 = 22;
export const SYS_DUP2: i64 = 33;
export const SYS_GETPID: i64 = 39;
export const SYS_EXIT: i64 = 60;
export const SYS_WAITPID: i64 = 61;
export const SYS_SPAWN: i64 = 200;
export const SYS_READDIR: i64 = 217;

export const O_RDONLY: i32 = 0;
export const O_WRONLY: i32 = 1;
export const O_CREAT: i32 = 64;

export function sysRead(fd: i32, buf: usize, count: i32): i32 {
  return syscall(SYS_READ, fd as i64, buf as i64, count as i64) as i32;
}

export function sysWrite(fd: i32, buf: usize, count: i32): i32 {
  return syscall(SYS_WRITE, fd as i64, buf as i64, count as i64) as i32;
}

export function sysOpen(path: usize, flags: i32): i32 {
  return syscall(SYS_OPEN, path as i64, flags as i64) as i32;
}

export function sysClose(fd: i32): i32 {
  return syscall(SYS_CLOSE, fd as i64) as i32;
}

export function sysPipe(fdsPtr: usize): i32 {
  return syscall(SYS_PIPE, fdsPtr as i64) as i32;
}

export function sysDup2(oldFd: i32, newFd: i32): i32 {
  return syscall(SYS_DUP2, oldFd as i64, newFd as i64) as i32;
}

export function sysGetpid(): i32 {
  return syscall(SYS_GETPID) as i32;
}

export function sysExit(code: i32): void {
  syscall(SYS_EXIT, code as i64);
}

export function sysWaitpid(pid: i32): i32 {
  return syscall(SYS_WAITPID, pid as i64) as i32;
}

export function sysSpawn(path: usize, fd0: i32, fd1: i32, fd2: i32): i32 {
  return syscall(SYS_SPAWN, path as i64, fd0 as i64, fd1 as i64, fd2 as i64) as i32;
}

export function sysReaddir(buf: usize, maxLen: i32): i32 {
  return syscall(SYS_READDIR, buf as i64, maxLen as i64) as i32;
}
