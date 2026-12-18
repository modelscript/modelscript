// SPDX-License-Identifier: AGPL-3.0-or-later
// Architecture-neutral, zero-allocation Ring-0 Kernel Log (KLog) ring buffer.
// Supports ISR-safe SMP logging via IrqSpinLock + HAL timestamp/CPU stamping and console flushing.
import { align8I32 } from "../../../core/num";
import {
  KERR_INVAL,
  memCopy,
  memZero,
} from "./types";
import {
  halConsoleWrite,
  halCpuId,
  halTimerNowNs,
} from "../arch/hal";
import {
  irqSpinInit,
  irqSpinLockSave,
  irqSpinUnlockRestore,
} from "../rtos/sync_smp";

export const KLOG_DEBUG: i32 = 0;
export const KLOG_INFO: i32 = 1;
export const KLOG_WARN: i32 = 2;
export const KLOG_ERROR: i32 = 3;
export const KLOG_FATAL: i32 = 4;

export const KLOG_MAX_MSG: i32 = 40;
export const KLOG_DEFAULT_CAP: i32 = 16;

const KLOG_ENTRY_MSG_OFFSET: usize = 24usize;
const KLOG_LOCK_OFFSET: usize = 20usize;
const KLOG_FMT_SCRATCH_BYTES: i32 = 128;

// Fixed 64-byte architecture-neutral log entry (24B header + 40B inline payload).
export struct KLogEntry {
  seq: i32;
  level: i32;
  cpuId: i32;
  msgLen: i32;
  timestampNs: i64;
  w0: i64;
  w1: i64;
  w2: i64;
  w3: i64;
  w4: i64;
}

// Ring buffer header with inline IrqSpinLock at byte offset 20 (lockNextTicket/lockNowServing/lockFlag).
export struct KLog {
  cap: i32;
  mask: i32;
  head: i32;
  totalWritten: i32;
  dropped: i32;
  lockNextTicket: i32;
  lockNowServing: i32;
  lockFlag: i32;
  halPtr: usize;
  entriesPtr: usize;
}

function normalizePow2Cap(capPow2: i32): i32 {
  let req: i32 = capPow2 if capPow2 > 2 else 2;
  let cap: i32 = 2;
  while (cap < req && cap < 1073741824) {
    cap = cap << 1;
  }
  return cap;
}

export function klogRequiredBytes(capPow2: i32): i32 {
  let cap: i32 = normalizePow2Cap(capPow2);
  // Header (8B-aligned) + cap * 64B entries + 64B snapshot entry + 128B formatting scratch
  return align8I32(sizeof(KLog)) + cap * sizeof(KLogEntry) + sizeof(KLogEntry) + KLOG_FMT_SCRATCH_BYTES;
}

@unsafe
export function klogInitAt(memPtr: usize, capPow2: i32, halPtr: usize): usize {
  if (memPtr == 0) return 0usize;
  let cap: i32 = normalizePow2Cap(capPow2);
  let totalBytes: i32 = klogRequiredBytes(cap);
  memZero(memPtr, totalBytes);

  let log: KLog = (memPtr as KLog);
  log.cap = cap;
  log.mask = cap - 1;
  log.head = 0;
  log.totalWritten = 0;
  log.dropped = 0;
  irqSpinInit(memPtr + KLOG_LOCK_OFFSET);
  log.halPtr = halPtr;
  log.entriesPtr = memPtr + (align8I32(sizeof(KLog)) as usize);
  return memPtr;
}

@isr_safe
@unsafe
export function klogWrite(logPtr: usize, level: i32, msgPtr: usize, msgLen: i32): i32 {
  if (logPtr == 0) return KERR_INVAL;
  let log: KLog = (logPtr as KLog);
  if (log.cap <= 0 || log.entriesPtr == 0) return KERR_INVAL;

  let copyLen: i32 = msgLen;
  if (msgPtr == 0 || copyLen < 0) copyLen = 0;
  if (copyLen > KLOG_MAX_MSG) copyLen = KLOG_MAX_MSG;

  let halPtr: usize = log.halPtr;
  let flags: usize = irqSpinLockSave(logPtr + KLOG_LOCK_OFFSET, halPtr);

  let seq: i32 = log.totalWritten;
  let slotIdx: i32 = log.head & log.mask;
  let entryPtr: usize = log.entriesPtr + ((slotIdx * sizeof(KLogEntry)) as usize);
  let ent: KLogEntry = (entryPtr as KLogEntry);

  ent.seq = seq;
  ent.level = level;
  ent.cpuId = halCpuId(halPtr);
  ent.msgLen = copyLen;
  ent.timestampNs = halTimerNowNs(halPtr);
  ent.w0 = 0i64;
  ent.w1 = 0i64;
  ent.w2 = 0i64;
  ent.w3 = 0i64;
  ent.w4 = 0i64;

  if (copyLen > 0) {
    memCopy(entryPtr + KLOG_ENTRY_MSG_OFFSET, msgPtr, copyLen);
  }

  log.head = (log.head + 1) & log.mask;
  log.totalWritten = seq + 1;
  if (seq >= log.cap) {
    log.dropped = log.dropped + 1;
  }

  irqSpinUnlockRestore(logPtr + KLOG_LOCK_OFFSET, halPtr, flags);
  return seq;
}

export function klogCount(logPtr: usize): i32 {
  if (logPtr == 0) return 0;
  let log: KLog = (logPtr as KLog);
  if (log.cap <= 0) return 0;
  let total: i32 = log.totalWritten;
  if (total <= 0) return 0;
  return total if total < log.cap else log.cap;
}

export function klogTotalWritten(logPtr: usize): i32 {
  if (logPtr == 0) return 0;
  let log: KLog = (logPtr as KLog);
  return log.totalWritten;
}

export function klogEntryMsgPtr(entryPtr: usize): usize {
  if (entryPtr == 0) return 0usize;
  return entryPtr + KLOG_ENTRY_MSG_OFFSET;
}

@unsafe
export function klogReadEntry(logPtr: usize, index: i32, outEntryPtr: usize): bool {
  if (logPtr == 0 || outEntryPtr == 0 || index < 0) return false;
  let log: KLog = (logPtr as KLog);
  if (log.cap <= 0 || log.entriesPtr == 0) return false;

  let halPtr: usize = log.halPtr;
  let flags: usize = irqSpinLockSave(logPtr + KLOG_LOCK_OFFSET, halPtr);

  let total: i32 = log.totalWritten;
  let count: i32 = total if total < log.cap else log.cap;
  if (total <= 0 || index >= count) {
    irqSpinUnlockRestore(logPtr + KLOG_LOCK_OFFSET, halPtr, flags);
    return false;
  }

  let oldestIdx: i32 = (log.head + log.cap - count) & log.mask;
  let slotIdx: i32 = (oldestIdx + index) & log.mask;
  let slotPtr: usize = log.entriesPtr + ((slotIdx * sizeof(KLogEntry)) as usize);
  memCopy(outEntryPtr, slotPtr, sizeof(KLogEntry));

  irqSpinUnlockRestore(logPtr + KLOG_LOCK_OFFSET, halPtr, flags);
  return true;
}

@unsafe
function writeAscii(dst: usize, pos: i32, src: usize, len: i32): i32 {
  if (len <= 0 || src == 0) return pos;
  memCopy(dst + (pos as usize), src, len);
  return pos + len;
}

@unsafe
function writeDecI64(dst: usize, pos: i32, val: i64): i32 {
  let p: i32 = pos;
  let v: i64 = val;
  if (v == (0i64)) {
    store<u8>(dst + (p as usize), 48u8);
    return p + 1;
  }
  if (v < (0i64)) {
    store<u8>(dst + (p as usize), 45u8);
    p += 1;
    let revStart: i32 = p;
    while (v != (0i64)) {
      let rem: i64 = v % (10i64);
      let digit: i32 = (-rem if rem < (0i64) else rem) as i32;
      store<u8>(dst + (p as usize), (48 + digit) as u8);
      p += 1;
      v = v / (10i64);
    }
    let lo: i32 = revStart;
    let hi: i32 = p - 1;
    while (lo < hi) {
      let a: u8 = load<u8>(dst + (lo as usize));
      let b: u8 = load<u8>(dst + (hi as usize));
      store<u8>(dst + (lo as usize), b);
      store<u8>(dst + (hi as usize), a);
      lo += 1;
      hi -= 1;
    }
    return p;
  }
  let revStart: i32 = p;
  while (v > (0i64)) {
    let digit: i32 = (v % (10i64)) as i32;
    store<u8>(dst + (p as usize), (48 + digit) as u8);
    p += 1;
    v = v / (10i64);
  }
  let lo: i32 = revStart;
  let hi: i32 = p - 1;
  while (lo < hi) {
    let a: u8 = load<u8>(dst + (lo as usize));
    let b: u8 = load<u8>(dst + (hi as usize));
    store<u8>(dst + (lo as usize), b);
    store<u8>(dst + (hi as usize), a);
    lo += 1;
    hi -= 1;
  }
  return p;
}

@unsafe
function writeLevelTag(dst: usize, pos: i32, level: i32): i32 {
  if (level == KLOG_DEBUG) return writeAscii(dst, pos, "[DEBUG] " as usize, 8);
  if (level == KLOG_INFO) return writeAscii(dst, pos, "[INFO] " as usize, 7);
  if (level == KLOG_WARN) return writeAscii(dst, pos, "[WARN] " as usize, 7);
  if (level == KLOG_ERROR) return writeAscii(dst, pos, "[ERROR] " as usize, 8);
  if (level == KLOG_FATAL) return writeAscii(dst, pos, "[FATAL] " as usize, 8);
  return writeAscii(dst, pos, "[LOG] " as usize, 6);
}

@unsafe
export function klogFlushToHal(logPtr: usize, halPtr: usize): i32 {
  if (logPtr == 0) return 0;
  let log: KLog = (logPtr as KLog);
  if (log.cap <= 0 || log.entriesPtr == 0) return 0;
  let targetHal: usize = halPtr if halPtr != 0 else log.halPtr;
  if (targetHal == 0) return 0;

  let scratchEntryPtr: usize = log.entriesPtr + ((log.cap * sizeof(KLogEntry)) as usize);
  let fmtBufPtr: usize = scratchEntryPtr + (sizeof(KLogEntry) as usize);

  let count: i32 = klogCount(logPtr);
  let flushed: i32 = 0;

  for (let i: i32 = 0; i < count; i++) {
    if (!klogReadEntry(logPtr, i, scratchEntryPtr)) break;
    let ent: KLogEntry = (scratchEntryPtr as KLogEntry);
    let pos: i32 = 0;
    pos = writeLevelTag(fmtBufPtr, pos, ent.level);
    pos = writeAscii(fmtBufPtr, pos, "seq=" as usize, 4);
    pos = writeDecI64(fmtBufPtr, pos, ent.seq as i64);
    pos = writeAscii(fmtBufPtr, pos, " cpu=" as usize, 5);
    pos = writeDecI64(fmtBufPtr, pos, ent.cpuId as i64);
    pos = writeAscii(fmtBufPtr, pos, " ts=" as usize, 4);
    pos = writeDecI64(fmtBufPtr, pos, ent.timestampNs);
    pos = writeAscii(fmtBufPtr, pos, " " as usize, 1);

    let mLen: i32 = ent.msgLen;
    if (mLen > 0) {
      if (mLen > KLOG_MAX_MSG) mLen = KLOG_MAX_MSG;
      pos = writeAscii(fmtBufPtr, pos, klogEntryMsgPtr(scratchEntryPtr), mLen);
    }
    store<u8>(fmtBufPtr + (pos as usize), 10u8);
    pos += 1;

    halConsoleWrite(targetHal, fmtBufPtr, pos);
    flushed += 1;
  }

  return flushed;
}
