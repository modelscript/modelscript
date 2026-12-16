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
export const DOS_SYS_PING: i64 = 16;
export const DOS_SYS_BRK: i64 = 17;
export const DOS_SYS_TFTP_GET: i64 = 18;
export const DOS_SYS_DHCP: i64 = 19;
export const DOS_SYS_DNS: i64 = 20;
export const DOS_SYS_HTTP_GET: i64 = 21;
export const DOS_SYS_YIELD: i64 = 22;
export const DOS_SYS_NVME_READ: i64 = 23;
export const DOS_SYS_NVME_WRITE: i64 = 24;
export const DOS_SYS_GETPID: i64 = 25;
export const DOS_SYS_EXEC_LINUX: i64 = 26;
export const DOS_SYS_SPAWN: i64 = 27;
export const DOS_SYS_KILL: i64 = 28;
export const DOS_SYS_PS: i64 = 29;
export const DOS_SYS_WAITPID: i64 = 30;
export const DOS_SYS_SET_DRIVE: i64 = 31;
export const DOS_SYS_GET_TICKS: i64 = 32;
export const DOS_SYS_XHCI_STATUS: i64 = 33;
export const DOS_SYS_GET_CPUS: i64 = 34;
export const DOS_SYS_GET_AP_TASKS: i64 = 35;
export const DOS_SYS_GET_AP_TICKS: i64 = 36;
export const DOS_SYS_GFX_TEXT: i64 = 37;
export const DOS_SYS_GUI_TERM: i64 = 38;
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

export function dosPing(ipBe: i32): i32 {
  return syscall(DOS_SYS_PING, ipBe as i64) as i32;
}

export function dosBrk(newEnd: usize): usize {
  return syscall(DOS_SYS_BRK, newEnd as i64) as usize;
}

export function dosTftpGet(ipBe: i32, remotePath: usize, outBuf: usize, maxLen: i32): i32 {
  return syscall(DOS_SYS_TFTP_GET, ipBe as i64, remotePath as i64, outBuf as i64, maxLen as i64) as i32;
}

export function dosDhcp(): i32 {
  return syscall(DOS_SYS_DHCP) as i32;
}

export function dosDnsResolve(hostPtr: usize): i32 {
  return syscall(DOS_SYS_DNS, hostPtr as i64) as i32;
}

export function dosHttpGet(ipBe: i32, port: i32, pathPtr: usize, outBuf: usize, maxLen: i32): i32 {
  let packed: i64 = (((ipBe as i64) & (0xFFFFFFFF as i64)) << 32) | ((port as i64) & (0xFFFF as i64));
  return syscall(DOS_SYS_HTTP_GET, packed, pathPtr as i64, outBuf as i64, maxLen as i64) as i32;
}

export function dosYield(): void {
  syscall(DOS_SYS_YIELD);
}

export function dosNvmeRead(lba: i64, outBuf: usize): i32 {
  return syscall(DOS_SYS_NVME_READ, lba, outBuf as i64) as i32;
}

export function dosNvmeWrite(lba: i64, inBuf: usize): i32 {
  return syscall(DOS_SYS_NVME_WRITE, lba, inBuf as i64) as i32;
}

export function dosGetPid(): i32 {
  return syscall(DOS_SYS_GETPID) as i32;
}

export function dosExecLinux(path: usize): i32 {
  return syscall(DOS_SYS_EXEC_LINUX, path as i64) as i32;
}

export function dosSpawn(path: usize): i32 {
  return syscall(DOS_SYS_SPAWN, path as i64) as i32;
}

export function dosKill(pid: i32): i32 {
  return syscall(DOS_SYS_KILL, pid as i64) as i32;
}

export function dosPs(outBuf: usize, maxLen: i32): i32 {
  return syscall(DOS_SYS_PS, outBuf as i64, maxLen as i64) as i32;
}

export function dosWaitPid(pid: i32): i32 {
  return syscall(DOS_SYS_WAITPID, pid as i64) as i32;
}

export function dosSetDrive(drv: i32): i32 {
  return syscall(DOS_SYS_SET_DRIVE, drv as i64) as i32;
}

export function dosGetTicks(): i32 {
  return syscall(DOS_SYS_GET_TICKS) as i32;
}

export function dosXhciStatus(): i32 {
  return syscall(DOS_SYS_XHCI_STATUS) as i32;
}

export function dosGetCpuCount(): i32 {
  return syscall(DOS_SYS_GET_CPUS) as i32;
}

export function dosGetApTasksRun(): i32 {
  return syscall(DOS_SYS_GET_AP_TASKS) as i32;
}

export function dosGetApTicks(): i32 {
  return syscall(DOS_SYS_GET_AP_TICKS) as i32;
}

export function dosGfxText(strPtr: usize, len: i32, x: i32, y: i32, color: i32): i32 {
  let xyPacked: i64 = (((x as i64) & (0xFFFFFFFF as i64)) << (32 as i64)) | ((y as i64) & (0xFFFFFFFF as i64));
  return syscall(DOS_SYS_GFX_TEXT, strPtr as i64, len as i64, xyPacked, color as i64) as i32;
}

export function dosGuiTerm(enable: i32): i32 {
  return syscall(DOS_SYS_GUI_TERM, enable as i64) as i32;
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
