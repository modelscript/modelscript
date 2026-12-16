// SPDX-License-Identifier: AGPL-3.0-or-later
// Deterministic In-Memory Simulated Architecture (WASM / Host Testing) ArchHal Backend.
// Provides simulated page-table roots with W^X enforcement, fault-safe user-space
// validation/copy through translated backing pages, IRQ save/restore nesting counter,
// IRQ mask/unmask/EOI bitmasks, simulated CPU ID & IPI counters, monotonic timer,
// and an in-memory console ring buffer.

import { stdAlloc, stdArenaInit } from "../../alloc/arena";
import {
  alignDownPage,
  isPageAligned,
  KERR_FAULT,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOMEM,
  KERR_OK,
  memCopy,
  memZero,
  MM_USER,
  MM_WRITE,
  mmFlagsValidWx,
  PAGE_SIZE,
} from "../core/types";
import { ARCH_WASM_SIM, ArchHal, HalCallArgs } from "./hal";

export const WASM_SIM_DEFAULT_MAX_ROOTS: i32 = 64;
export const WASM_SIM_DEFAULT_MAX_MAPS: i32 = 1024;

const WASM_SIM_USER_VA_MIN: usize = 0x1000;
const WASM_SIM_USER_VA_MAX: usize = 0x7FFFEFFF;
const WASM_SIM_ROOT_BASE: usize = 0x100000;

export struct WasmSimRoot {
  active: i32;
  id: i32;
  mapCount: i32;
  gen: i32;
  rootPhys: usize;
}

export struct WasmSimMapEntry {
  valid: i32;
  mmFlags: i32;
  rootPhys: usize;
  vaPage: usize;
  paPage: usize;
}

export struct WasmSimHalState {
  rootsPtr: usize;
  maxRoots: i32;
  activeRootCount: i32;
  mapsPtr: usize;
  maxMaps: i32;
  activeMapCount: i32;
  activeRoot: usize;
  curCpuId: i32;
  irqEnabled: i32;
  irqNesting: i32;
  irqSaveCount: i32;
  irqRestoreCount: i32;
  irqMaskBits: i64;
  irqEoiBits: i64;
  irqEoiCount: i32;
  lastEoiVec: i32;
  lastIpiTarget: i32;
  lastIpiVec: i32;
  tlbFlushCount: i64;
  tlbShootdownCount: i64;
  ipiCount: i64;
  pauseCount: i64;
  switchCount: i64;
  lastFlushVa: usize;
  timerNs: i64;
  consoleBuf: usize;
  consoleCap: i32;
  consoleLen: i32;
  consoleHead: i32;
  consoleTotalBytes: i32;
}

@no_alloc
function simRootAt(st: WasmSimHalState, idx: i32): usize {
  return st.rootsPtr + ((idx * sizeof(WasmSimRoot)) as usize);
}

@no_alloc
function simMapAt(st: WasmSimHalState, idx: i32): usize {
  return st.mapsPtr + ((idx * sizeof(WasmSimMapEntry)) as usize);
}

@no_alloc
function simFindRoot(st: WasmSimHalState, rootPhys: usize): usize {
  if (st.rootsPtr == 0 || rootPhys == 0) return 0;
  for (let i: i32 = 0; i < st.maxRoots; i++) {
    let rp: usize = simRootAt(st, i);
    let r: WasmSimRoot = changetype<WasmSimRoot>(rp);
    if (r.active != 0 && r.rootPhys == rootPhys) return rp;
  }
  return 0;
}

@no_alloc
function simFindMap(st: WasmSimHalState, rootPhys: usize, vaPage: usize): usize {
  if (st.mapsPtr == 0 || rootPhys == 0) return 0;
  for (let i: i32 = 0; i < st.maxMaps; i++) {
    let mp: usize = simMapAt(st, i);
    let m: WasmSimMapEntry = changetype<WasmSimMapEntry>(mp);
    if (m.valid != 0 && m.rootPhys == rootPhys && m.vaPage == vaPage) return mp;
  }
  return 0;
}

@no_alloc
function simMmCreateRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  if (st.rootsPtr == 0) return KERR_NOMEM;

  for (let i: i32 = 0; i < st.maxRoots; i++) {
    let rp: usize = simRootAt(st, i);
    let r: WasmSimRoot = changetype<WasmSimRoot>(rp);
    if (r.active == 0) {
      r.active = 1;
      r.id = i;
      r.mapCount = 0;
      r.gen += 1;
      let phys: usize = WASM_SIM_ROOT_BASE + (((i + 1) as usize) * PAGE_SIZE);
      r.rootPhys = phys;
      st.activeRootCount += 1;
      pkt.ret = phys as i64;
      return KERR_OK;
    }
  }
  return KERR_NOMEM;
}

@no_alloc
function simMmDestroyRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let rootPhys: usize = pkt.a0 as usize;
  if (halPtr == 0 || rootPhys == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);

  let rp: usize = simFindRoot(st, rootPhys);
  if (rp == 0) return KERR_INVAL;

  if (st.mapsPtr != 0) {
    for (let i: i32 = 0; i < st.maxMaps; i++) {
      let mp: usize = simMapAt(st, i);
      let m: WasmSimMapEntry = changetype<WasmSimMapEntry>(mp);
      if (m.valid != 0 && m.rootPhys == rootPhys) {
        m.valid = 0;
        m.mmFlags = 0;
        m.rootPhys = 0;
        m.vaPage = 0;
        m.paPage = 0;
        if (st.activeMapCount > 0) st.activeMapCount -= 1;
      }
    }
  }

  let r: WasmSimRoot = changetype<WasmSimRoot>(rp);
  r.active = 0;
  r.mapCount = 0;
  r.rootPhys = 0;
  if (st.activeRootCount > 0) st.activeRootCount -= 1;
  if (st.activeRoot == rootPhys) st.activeRoot = 0;
  return KERR_OK;
}

@no_alloc
function simMmMapPage(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let rootPhys: usize = pkt.a0 as usize;
  let va: usize = pkt.a1 as usize;
  let pa: usize = pkt.a2 as usize;
  let mmFlags: i32 = pkt.a3 as i32;

  if (halPtr == 0 || rootPhys == 0) return KERR_INVAL;
  if (!isPageAligned(va) || !isPageAligned(pa)) return KERR_INVAL;
  if (!mmFlagsValidWx(mmFlags)) return KERR_INVAL;

  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);

  let rp: usize = simFindRoot(st, rootPhys);
  if (rp == 0) return KERR_INVAL;
  let r: WasmSimRoot = changetype<WasmSimRoot>(rp);

  let existing: usize = simFindMap(st, rootPhys, va);
  if (existing != 0) {
    let m: WasmSimMapEntry = changetype<WasmSimMapEntry>(existing);
    m.paPage = pa;
    m.mmFlags = mmFlags;
    return KERR_OK;
  }

  if (st.mapsPtr == 0) return KERR_NOMEM;
  for (let i: i32 = 0; i < st.maxMaps; i++) {
    let mp: usize = simMapAt(st, i);
    let m: WasmSimMapEntry = changetype<WasmSimMapEntry>(mp);
    if (m.valid == 0) {
      m.valid = 1;
      m.rootPhys = rootPhys;
      m.vaPage = va;
      m.paPage = pa;
      m.mmFlags = mmFlags;
      r.mapCount += 1;
      st.activeMapCount += 1;
      return KERR_OK;
    }
  }
  return KERR_NOMEM;
}

@no_alloc
function simMmUnmapPage(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let rootPhys: usize = pkt.a0 as usize;
  let va: usize = pkt.a1 as usize;
  if (halPtr == 0 || rootPhys == 0 || !isPageAligned(va)) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);

  let rp: usize = simFindRoot(st, rootPhys);
  if (rp == 0) return KERR_INVAL;
  let mp: usize = simFindMap(st, rootPhys, va);
  if (mp == 0) return KERR_NOENT;

  let m: WasmSimMapEntry = changetype<WasmSimMapEntry>(mp);
  m.valid = 0;
  m.mmFlags = 0;
  m.rootPhys = 0;
  m.vaPage = 0;
  m.paPage = 0;
  let r: WasmSimRoot = changetype<WasmSimRoot>(rp);
  if (r.mapCount > 0) r.mapCount -= 1;
  if (st.activeMapCount > 0) st.activeMapCount -= 1;
  return KERR_OK;
}

@no_alloc
function simMmTranslate(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let rootPhys: usize = pkt.a0 as usize;
  let va: usize = pkt.a1 as usize;
  if (halPtr == 0 || rootPhys == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  if (simFindRoot(st, rootPhys) == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let pageVa: usize = alignDownPage(va);
  let mp: usize = simFindMap(st, rootPhys, pageVa);
  if (mp == 0) {
    pkt.ret = 0 as i64;
    return KERR_NOENT;
  }
  let m: WasmSimMapEntry = changetype<WasmSimMapEntry>(mp);
  let pageOff: usize = ((va as i64) & (4095 as i64)) as usize;
  pkt.ret = (m.paPage + pageOff) as i64;
  return KERR_OK;
}

@no_alloc
function simMmSwitchRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let rootPhys: usize = pkt.a0 as usize;
  if (halPtr == 0 || rootPhys == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  if (simFindRoot(st, rootPhys) == 0) return KERR_INVAL;
  st.activeRoot = rootPhys;
  st.switchCount += 1 as i64;
  return KERR_OK;
}

@no_alloc
function simMmTlbFlushPage(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let va: usize = pkt.a0 as usize;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
      st.tlbFlushCount += 1 as i64;
      st.lastFlushVa = va;
    }
  }
  return KERR_OK;
}

@no_alloc
function simMmTlbShootdown(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let va: usize = pkt.a0 as usize;
  let cpuMask: i64 = pkt.a1;
  if (halPtr == 0) return KERR_OK;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_OK;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  st.tlbFlushCount += 1 as i64;
  st.tlbShootdownCount += 1 as i64;
  st.lastFlushVa = va;
  if (cpuMask != (0 as i64)) {
    let maxCpus: i32 = hal.cpuCount > 0 ? hal.cpuCount : 1;
    if (maxCpus > 64) maxCpus = 64;
    for (let c: i32 = 0; c < maxCpus; c++) {
      if (c != st.curCpuId && ((cpuMask >> (c as i64)) & (1 as i64)) != (0 as i64)) {
        st.ipiCount += 1 as i64;
      }
    }
  }
  return KERR_OK;
}

@isr_safe
function simIrqSave(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  let prev: i64 = st.irqEnabled != 0 ? (1 as i64) : (0 as i64);
  st.irqEnabled = 0;
  st.irqNesting += 1;
  st.irqSaveCount += 1;
  pkt.ret = prev;
  return KERR_OK;
}

@isr_safe
function simIrqRestore(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let savedFlags: i64 = pkt.a0;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  if (st.irqNesting > 0) st.irqNesting -= 1;
  st.irqEnabled = (savedFlags != (0 as i64) && st.irqNesting == 0) ? 1 : 0;
  st.irqRestoreCount += 1;
  return KERR_OK;
}

@isr_safe
function simIrqMask(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let vec: i32 = pkt.a0 as i32;
  if (halPtr == 0 || vec < 0 || vec >= 64) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  st.irqMaskBits = st.irqMaskBits | ((1 as i64) << (vec as i64));
  return KERR_OK;
}

@isr_safe
function simIrqUnmask(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let vec: i32 = pkt.a0 as i32;
  if (halPtr == 0 || vec < 0 || vec >= 64) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  st.irqMaskBits = st.irqMaskBits & (((1 as i64) << (vec as i64)) ^ (-1 as i64));
  return KERR_OK;
}

@isr_safe
function simIrqEoi(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let vec: i32 = pkt.a0 as i32;
  if (halPtr == 0 || vec < 0 || vec >= 64) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  st.irqEoiBits = st.irqEoiBits | ((1 as i64) << (vec as i64));
  st.irqEoiCount += 1;
  st.lastEoiVec = vec;
  return KERR_OK;
}

@isr_safe
function simCpuId(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  pkt.ret = changetype<WasmSimHalState>(hal.statePtr).curCpuId as i64;
  return KERR_OK;
}

@isr_safe
function simCpuPause(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      changetype<WasmSimHalState>(hal.statePtr).pauseCount += 1 as i64;
    }
  }
  return KERR_OK;
}

@no_alloc
function simCpuSendIpi(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let targetCpu: i32 = pkt.a0 as i32;
  let vec: i32 = pkt.a1 as i32;
  if (halPtr == 0 || targetCpu < 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (targetCpu >= hal.cpuCount || hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  st.ipiCount += 1 as i64;
  st.lastIpiTarget = targetCpu;
  st.lastIpiVec = vec;
  return KERR_OK;
}

@no_alloc
function simTimerNowNs(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  pkt.ret = changetype<WasmSimHalState>(hal.statePtr).timerNs;
  return KERR_OK;
}

@no_alloc
function simCheckUserRange(
  hal: ArchHal,
  st: WasmSimHalState,
  userVa: usize,
  len: i32,
  requireWrite: bool
): i32 {
  if (len == 0) return KERR_OK;
  if (len < 0 || userVa == 0) return KERR_FAULT;
  if (userVa < hal.userVaMin || userVa > hal.userVaMax) return KERR_FAULT;
  let end: usize = userVa + (len as usize);
  if (end < userVa || end - (1 as usize) > hal.userVaMax) return KERR_FAULT;
  if (st.activeRoot == 0) return KERR_FAULT;

  let curPage: usize = alignDownPage(userVa);
  let lastPage: usize = alignDownPage(end - (1 as usize));
  while (curPage <= lastPage) {
    let mp: usize = simFindMap(st, st.activeRoot, curPage);
    if (mp == 0) return KERR_FAULT;
    let m: WasmSimMapEntry = changetype<WasmSimMapEntry>(mp);
    if ((m.mmFlags & MM_USER) == 0) return KERR_FAULT;
    if (requireWrite && (m.mmFlags & MM_WRITE) == 0) return KERR_FAULT;
    let nextPage: usize = curPage + PAGE_SIZE;
    if (nextPage < curPage) break;
    curPage = nextPage;
  }
  return KERR_OK;
}

@no_alloc
function simUserValidate(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let va: usize = pkt.a0 as usize;
  let len: i32 = pkt.a1 as i32;
  let isWrite: bool = pkt.a2 != (0 as i64);
  if (halPtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  let rc: i32 = simCheckUserRange(hal, st, va, len, isWrite);
  pkt.ret = rc == KERR_OK ? (1 as i64) : (0 as i64);
  return KERR_OK;
}

@no_alloc
function simCopyUser(
  hal: ArchHal,
  st: WasmSimHalState,
  kernelAddr: usize,
  userAddr: usize,
  len: i32,
  toUser: bool
): i32 {
  if (kernelAddr == 0 || len < 0) return KERR_INVAL;
  if (len == 0) return KERR_OK;
  let rc: i32 = simCheckUserRange(hal, st, userAddr, len, toUser);
  if (rc != KERR_OK) return KERR_FAULT;

  let copied: i32 = 0;
  while (copied < len) {
    let curVa: usize = userAddr + (copied as usize);
    let pageOff: i32 = ((curVa as i64) & (4095 as i64)) as i32;
    let chunk: i32 = 4096 - pageOff;
    if (chunk > len - copied) chunk = len - copied;
    let mp: usize = simFindMap(st, st.activeRoot, alignDownPage(curVa));
    if (mp == 0) return KERR_FAULT;
    let m: WasmSimMapEntry = changetype<WasmSimMapEntry>(mp);
    let pa: usize = m.paPage + (pageOff as usize);
    if (pa == 0) return KERR_FAULT;
    if (toUser) memCopy(pa, kernelAddr + (copied as usize), chunk);
    else memCopy(kernelAddr + (copied as usize), pa, chunk);
    copied += chunk;
  }
  return KERR_OK;
}

@no_alloc
function simCopyFromUser(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  return simCopyUser(hal, st, pkt.a0 as usize, pkt.a1 as usize, pkt.a2 as i32, false);
}

@no_alloc
function simCopyToUser(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  return simCopyUser(hal, st, pkt.a1 as usize, pkt.a0 as usize, pkt.a2 as i32, true);
}

@isr_safe
function simConsoleWrite(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let ptr: usize = pkt.a0 as usize;
  let len: i32 = pkt.a1 as i32;
  if (halPtr == 0 || ptr == 0 || len <= 0) {
    pkt.ret = 0 as i64;
    return KERR_OK;
  }
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  if (st.consoleBuf == 0 || st.consoleCap <= 0) {
    pkt.ret = 0 as i64;
    return KERR_OK;
  }

  for (let i: i32 = 0; i < len; i++) {
    let ch: u8 = load<u8>(ptr + (i as usize));
    store<u8>(st.consoleBuf + (st.consoleHead as usize), ch);
    st.consoleHead += 1;
    if (st.consoleHead >= st.consoleCap) st.consoleHead = 0;
    if (st.consoleLen < st.consoleCap) st.consoleLen += 1;
    st.consoleTotalBytes += 1;
  }
  pkt.ret = len as i64;
  return KERR_OK;
}

export fn wasmSimSetCpuId(halPtr: usize, cpuId: i32): i32 {
  if (halPtr == 0 || cpuId < 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (cpuId >= hal.cpuCount || hal.statePtr == 0) return KERR_INVAL;
  changetype<WasmSimHalState>(hal.statePtr).curCpuId = cpuId;
  return KERR_OK;
}

export fn wasmSimAdvanceTimeNs(halPtr: usize, deltaNs: i64): i64 {
  if (halPtr == 0) return 0 as i64;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return 0 as i64;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  if (deltaNs > (0 as i64)) st.timerNs += deltaNs;
  return st.timerNs;
}

export fn wasmSimHalAttachTables(
  halPtr: usize,
  rootsBuf: usize,
  maxRoots: i32,
  mapsBuf: usize,
  maxMaps: i32
): i32 {
  if (halPtr == 0 || rootsBuf == 0 || mapsBuf == 0 || maxRoots <= 0 || maxMaps <= 0) {
    return KERR_INVAL;
  }
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);
  memZero(rootsBuf, maxRoots * sizeof(WasmSimRoot));
  memZero(mapsBuf, maxMaps * sizeof(WasmSimMapEntry));
  st.rootsPtr = rootsBuf;
  st.maxRoots = maxRoots;
  st.activeRootCount = 0;
  st.mapsPtr = mapsBuf;
  st.maxMaps = maxMaps;
  st.activeMapCount = 0;
  st.activeRoot = 0;
  return KERR_OK;
}

export fn wasmSimHalInitAt(
  halPtr: usize,
  stateBuf: usize,
  cpuCount: i32,
  consoleBuf: usize,
  consoleCap: i32
): usize {
  if (halPtr == 0 || stateBuf == 0) return 0;

  let cpus: i32 = cpuCount > 0 ? cpuCount : 1;
  let rootsCap: i32 = WASM_SIM_DEFAULT_MAX_ROOTS;
  let mapsCap: i32 = WASM_SIM_DEFAULT_MAX_MAPS;
  let rootsBytes: i32 = rootsCap * sizeof(WasmSimRoot);
  let mapsBytes: i32 = mapsCap * sizeof(WasmSimMapEntry);
  let rootsBuf: usize = stdAlloc(rootsBytes);
  let mapsBuf: usize = stdAlloc(mapsBytes);
  memZero(rootsBuf, rootsBytes);
  memZero(mapsBuf, mapsBytes);

  let st: WasmSimHalState = changetype<WasmSimHalState>(stateBuf);
  st.rootsPtr = rootsBuf;
  st.maxRoots = rootsCap;
  st.activeRootCount = 0;
  st.mapsPtr = mapsBuf;
  st.maxMaps = mapsCap;
  st.activeMapCount = 0;
  st.activeRoot = 0;
  st.curCpuId = 0;
  st.irqEnabled = 1;
  st.irqNesting = 0;
  st.irqSaveCount = 0;
  st.irqRestoreCount = 0;
  st.irqMaskBits = 0 as i64;
  st.irqEoiBits = 0 as i64;
  st.irqEoiCount = 0;
  st.lastEoiVec = -1;
  st.lastIpiTarget = -1;
  st.lastIpiVec = -1;
  st.tlbFlushCount = 0 as i64;
  st.tlbShootdownCount = 0 as i64;
  st.ipiCount = 0 as i64;
  st.pauseCount = 0 as i64;
  st.switchCount = 0 as i64;
  st.lastFlushVa = 0;
  st.timerNs = 0 as i64;
  st.consoleBuf = consoleBuf;
  st.consoleCap = consoleCap > 0 ? consoleCap : 0;
  st.consoleLen = 0;
  st.consoleHead = 0;
  st.consoleTotalBytes = 0;

  let hal: ArchHal = changetype<ArchHal>(halPtr);
  hal.archId = ARCH_WASM_SIM;
  hal.pageSize = 4096;
  hal.addrBits = 32;
  hal.cpuCount = cpus;
  hal.userVaMin = WASM_SIM_USER_VA_MIN;
  hal.userVaMax = WASM_SIM_USER_VA_MAX;
  hal.statePtr = stateBuf;

  hal.mmCreateRootFn = fnAddr(simMmCreateRoot);
  hal.mmDestroyRootFn = fnAddr(simMmDestroyRoot);
  hal.mmMapPageFn = fnAddr(simMmMapPage);
  hal.mmUnmapPageFn = fnAddr(simMmUnmapPage);
  hal.mmTranslateFn = fnAddr(simMmTranslate);
  hal.mmSwitchRootFn = fnAddr(simMmSwitchRoot);
  hal.mmTlbFlushPageFn = fnAddr(simMmTlbFlushPage);
  hal.mmTlbShootdownFn = fnAddr(simMmTlbShootdown);

  hal.irqSaveFn = fnAddr(simIrqSave);
  hal.irqRestoreFn = fnAddr(simIrqRestore);
  hal.irqMaskFn = fnAddr(simIrqMask);
  hal.irqUnmaskFn = fnAddr(simIrqUnmask);
  hal.irqEoiFn = fnAddr(simIrqEoi);
  hal.cpuIdFn = fnAddr(simCpuId);
  hal.cpuPauseFn = fnAddr(simCpuPause);
  hal.cpuSendIpiFn = fnAddr(simCpuSendIpi);
  hal.timerNowNsFn = fnAddr(simTimerNowNs);

  hal.userValidateFn = fnAddr(simUserValidate);
  hal.copyFromUserFn = fnAddr(simCopyFromUser);
  hal.copyToUserFn = fnAddr(simCopyToUser);
  hal.consoleWriteFn = fnAddr(simConsoleWrite);

  return halPtr;
}

@Provide
@Named("wasm_sim")
export fn provideWasmSimHal(): ArchHal {
  stdArenaInit(32);
  let halPtr: usize = stdAlloc(sizeof(ArchHal));
  let stateBuf: usize = stdAlloc(sizeof(WasmSimHalState));
  let conBuf: usize = stdAlloc(4096);
  wasmSimHalInitAt(halPtr, stateBuf, 4, conBuf, 4096);
  return changetype<ArchHal>(halPtr);
}
