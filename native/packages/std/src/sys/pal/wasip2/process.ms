// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI Preview 2 PAL capability: subprocess management (unsupported in WASI Preview 2).

const ERR_ENOSYS: i32 = 38;

export function palProcessSpawn(_pathPtr: usize, _pathLen: usize, _argvPtr: usize, _argvCount: i32): i32 { return -ERR_ENOSYS; }
export function palProcessWait(_pid: i32, _outStatusPtr: usize): i32 { return -ERR_ENOSYS; }
export function palProcessTryWait(_pid: i32, _outStatusPtr: usize): i32 { return -ERR_ENOSYS; }
export function palProcessKill(_pid: i32, _sig: i32): i32 { return -ERR_ENOSYS; }
export function palProcessSpawnIo(_pp: usize, _pl: usize, _ap: usize, _ac: i32, _cp: usize, _cl: usize, _op: usize, _ol: usize, _ep: usize, _el: usize): i32 { return -ERR_ENOSYS; }
export function palProcessSpawnPiped(_pp: usize, _pl: usize, _ap: usize, _ac: i32, _cp: usize, _cl: usize, _ofp: usize): i32 { return -ERR_ENOSYS; }
export function palProcessReadPipe(_fd: i32, _ptr: usize, _len: usize): i32 { return -ERR_ENOSYS; }
export function palProcessWritePipe(_fd: i32, _ptr: usize, _len: usize): i32 { return -ERR_ENOSYS; }
export function palProcessClosePipe(_fd: i32): i32 { return -ERR_ENOSYS; }
