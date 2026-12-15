// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimalist DOS-like Ring-3 Syscall Wrappers (for elf64.ms --userland).

export const DOS_SYS_READ_KEY: i64 = 0;
export const DOS_SYS_WRITE: i64 = 1;
export const DOS_SYS_READ_FILE: i64 = 2;
export const DOS_SYS_WRITE_FILE: i64 = 3;
export const DOS_SYS_DIR: i64 = 4;
export const DOS_SYS_DELETE: i64 = 5;
export const DOS_SYS_RENAME: i64 = 6;
export const DOS_SYS_EXEC: i64 = 7;
export const DOS_SYS_CLS: i64 = 8;
export const DOS_SYS_SLEEP: i64 = 9;
export const DOS_SYS_BEEP: i64 = 10;
export const DOS_SYS_CHDIR: i64 = 11;
export const DOS_SYS_MKDIR: i64 = 12;
export const DOS_SYS_RMDIR: i64 = 13;
export const DOS_SYS_CHCP: i64 = 14;
export const DOS_SYS_EXIT: i64 = 60;

export function dosWrite(ptr: usize, len: i32): i32 {
  return syscall(DOS_SYS_WRITE, ptr as i64, len as i64) as i32;
}

export function dosReadKey(): i32 {
  return syscall(DOS_SYS_READ_KEY) as i32;
}

export function dosReadFile(path: usize, outBuf: usize, maxLen: i32): i32 {
  return syscall(DOS_SYS_READ_FILE, path as i64, outBuf as i64, maxLen as i64) as i32;
}

export function dosWriteFile(path: usize, data: usize, len: i32): i32 {
  return syscall(DOS_SYS_WRITE_FILE, path as i64, data as i64, len as i64) as i32;
}

export function dosDir(outBuf: usize, maxLen: i32): i32 {
  return syscall(DOS_SYS_DIR, outBuf as i64, maxLen as i64) as i32;
}

export function dosDelete(path: usize): i32 {
  return syscall(DOS_SYS_DELETE, path as i64) as i32;
}

export function dosRename(oldPath: usize, newPath: usize): i32 {
  return syscall(DOS_SYS_RENAME, oldPath as i64, newPath as i64) as i32;
}

export function dosExec(path: usize): i32 {
  return syscall(DOS_SYS_EXEC, path as i64) as i32;
}

export function dosCls(): void {
  syscall(DOS_SYS_CLS);
}

export function dosSleep(ms: i32): void {
  syscall(DOS_SYS_SLEEP, ms as i64);
}

export function dosBeep(freqHz: i32, ms: i32): void {
  syscall(DOS_SYS_BEEP, freqHz as i64, ms as i64);
}

export function dosChdir(path: usize): i32 {
  return syscall(DOS_SYS_CHDIR, path as i64) as i32;
}

export function dosMkdir(path: usize): i32 {
  return syscall(DOS_SYS_MKDIR, path as i64) as i32;
}

export function dosRmdir(path: usize): i32 {
  return syscall(DOS_SYS_RMDIR, path as i64) as i32;
}

export function dosChcp(cp: i32): i32 {
  return syscall(DOS_SYS_CHCP, cp as i64) as i32;
}

export function dosExit(code: i32): void {
  syscall(DOS_SYS_EXIT, code as i64);
}
