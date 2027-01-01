// SPDX-License-Identifier: AGPL-3.0-or-later
// iOS PAL capability: subprocess management (disallowed by the iOS app sandbox).

const ERR_ENOSYS: i32 = 38;

export function palProcessSpawn(_pathPtr: usize, _pathLen: usize, _argvPtr: usize, _argvCount: i32): i32 {
  return -ERR_ENOSYS;
}

export function palProcessWait(_pid: i32, _outStatusPtr: usize): i32 {
  return -ERR_ENOSYS;
}

export function palProcessTryWait(_pid: i32, _outStatusPtr: usize): i32 {
  return -ERR_ENOSYS;
}

export function palProcessKill(_pid: i32, _sig: i32): i32 {
  return -ERR_ENOSYS;
}

export function palProcessSpawnIo(
  _pathPtr: usize,
  _pathLen: usize,
  _argvPtr: usize,
  _argvCount: i32,
  _cwdPtr: usize,
  _cwdLen: usize,
  _outPtr: usize,
  _outLen: usize,
  _errPtr: usize,
  _errLen: usize
): i32 {
  return -ERR_ENOSYS;
}

export function palProcessSpawnPiped(
  _pathPtr: usize,
  _pathLen: usize,
  _argvPtr: usize,
  _argvCount: i32,
  _cwdPtr: usize,
  _cwdLen: usize,
  _outFdsPtr: usize
): i32 {
  return -ERR_ENOSYS;
}

export function palProcessReadPipe(_fd: i32, _ptr: usize, _len: usize): i32 {
  return -ERR_ENOSYS;
}

export function palProcessWritePipe(_fd: i32, _ptr: usize, _len: usize): i32 {
  return -ERR_ENOSYS;
}

export function palProcessClosePipe(_fd: i32): i32 {
  return -ERR_ENOSYS;
}
