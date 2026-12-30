// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI PAL capability: descriptor readiness polling via `poll_oneoff`.
// Uses low-memory scratch slots `128..271` (up to 3 x 48-byte `subscription` structs) and
// `288..383` (up to 3 x 32-byte `event` structs), safely above `SCRATCH_RECORD` (64..127)
// and below `arena.ms` (512..527) and the data segment (1024).
import { SCRATCH_COUNT } from "@modelscript/std/sys/pal";

@external("wasi_snapshot_preview1", "poll_oneoff")
@alloc(NoRetain)
declare function wasiPollOneoff(inPtr: usize, outPtr: usize, nsubs: i32, neventsPtr: usize): i32;

export const POLL_READ: i32 = 1;
export const POLL_WRITE: i32 = 2;
export const POLL_ERROR: i32 = 4;

// WASI Preview 1 subscription/event layout constants.
const SCRATCH_SUBS: usize = 128;
const SCRATCH_EVENTS: usize = 288;
const SUB_SIZE: usize = 48;
const EVENT_SIZE: usize = 32;

const WASI_EVENTTYPE_CLOCK: u8 = 0u8;
const WASI_EVENTTYPE_FD_READ: u8 = 1u8;
const WASI_EVENTTYPE_FD_WRITE: u8 = 2u8;
const WASI_CLOCKID_MONOTONIC: i32 = 1;
const WASI_EBADF: i32 = 8;

function zeroRegion(ptr: usize, len: usize): void {
  unsafe {
    let dst = ptr as u8*;
    let i: usize = 0;
    while (i < len) {
      dst[i] = 0u8;
      i += 1;
    }
  }
}

function writeFdSubscription(slot: usize, userdata: u64, tag: u8, fd: i32): void {
  zeroRegion(slot, SUB_SIZE);
  unsafe {
    (slot as u64*)[0] = userdata;
    ((slot + 8) as u8*)[0] = tag;
    ((slot + 16) as i32*)[0] = fd;
  }
}

function writeClockTimeoutSubscription(slot: usize, userdata: u64, timeoutNs: u64): void {
  zeroRegion(slot, SUB_SIZE);
  unsafe {
    (slot as u64*)[0] = userdata;
    ((slot + 8) as u8*)[0] = WASI_EVENTTYPE_CLOCK;
    ((slot + 16) as i32*)[0] = WASI_CLOCKID_MONOTONIC;
    ((slot + 24) as u64*)[0] = timeoutNs;
    ((slot + 32) as u64*)[0] = 1 as u64;
  }
  // flags at offset 40..41 remain 0 (relative timeout).
}

// Polls a single descriptor for `POLL_READ` / `POLL_WRITE` readiness with optional monotonic
// timeout (`timeoutNs > 0`). Returns a bitmask of `POLL_READ | POLL_WRITE | POLL_ERROR`,
// `0` on timeout / no events, or `-errno` on failure.
export function pollFdReadiness(fd: i32, events: i32, timeoutNs: u64): i32 {
  if (fd < 0) return -WASI_EBADF;

  let subsAddr: usize = 0;
  let eventsAddr: usize = 0;
  let countAddr: usize = 0;
  unsafe {
    let frame = __stackAlloc(SUB_SIZE * 3 + EVENT_SIZE * 3 + 8);
    subsAddr = frame;
    eventsAddr = frame + SUB_SIZE * 3;
    countAddr = eventsAddr + EVENT_SIZE * 3;
  }

  let nsubs: i32 = 0;
  if ((events & POLL_READ) != 0) {
    writeFdSubscription(subsAddr + (nsubs as usize) * SUB_SIZE, 1 as u64, WASI_EVENTTYPE_FD_READ, fd);
    nsubs += 1;
  }
  if ((events & POLL_WRITE) != 0) {
    writeFdSubscription(subsAddr + (nsubs as usize) * SUB_SIZE, 2 as u64, WASI_EVENTTYPE_FD_WRITE, fd);
    nsubs += 1;
  }
  if (timeoutNs > (0 as u64)) {
    writeClockTimeoutSubscription(subsAddr + (nsubs as usize) * SUB_SIZE, 3 as u64, timeoutNs);
    nsubs += 1;
  }
  if (nsubs == 0) return 0;

  let nevents: i32 = 0;
  unsafe {
    let err = wasiPollOneoff(subsAddr, eventsAddr, nsubs, countAddr);
    if (err != 0) return -err;
    nevents = (countAddr as i32*)[0];
  }
  if (nevents <= 0) return 0;
  if (nevents > nsubs) nevents = nsubs;

  let ready: i32 = 0;
  let i: i32 = 0;
  while (i < nevents) {
    let ev = eventsAddr + (i as usize) * EVENT_SIZE;
    let evErr: i32 = 0;
    let evType: u8 = 0u8;
    unsafe {
      let evBytes = ev as u8*;
      evErr = (evBytes[8] as i32) | ((evBytes[9] as i32) << 8);
      evType = evBytes[10];
    }
    if (evType == WASI_EVENTTYPE_FD_READ) {
      ready = ready | POLL_READ;
      if (evErr != 0) ready = ready | POLL_ERROR;
    } else if (evType == WASI_EVENTTYPE_FD_WRITE) {
      ready = ready | POLL_WRITE;
      if (evErr != 0) ready = ready | POLL_ERROR;
    }
    i += 1;
  }
  return ready;
}
