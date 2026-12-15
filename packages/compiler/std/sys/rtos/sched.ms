// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable O(1) fixed-priority RTOS scheduler, PerCpu state, and synchronous IPC.
// Runs identically on WebAssembly and bare-metal x86-64 / AArch64 / RISC-V.
import { alloc, arenaInitThread, ThreadArena } from "../../../stage0/arena";

export const MAX_PROCS: i32 = 32;
export const MAX_PRIOS: i32 = 32;

export const PROC_UNUSED: i32 = 0;
export const PROC_READY: i32 = 1;
export const PROC_RUN: i32 = 2;
export const PROC_BLOCK_RECV: i32 = 3;
export const PROC_BLOCK_SEND: i32 = 4;
export const PROC_SLEEP: i32 = 5;
export const PROC_ZOMBIE: i32 = 6;

export const WAIT_NONE: i32 = 0;
export const WAIT_CHILD: i32 = 1;
export const WAIT_IO: i32 = 2;

export const SYS_YIELD: i64 = 0;
export const SYS_IPC_SEND: i64 = 1;
export const SYS_IPC_RECV: i64 = 2;
export const SYS_PRINT: i64 = 3;
export const SYS_GETPID: i64 = 4;

export struct Process {
  pid: i32;
  state: i32;
  priority: i32;
  nextPid: i32;
  pml4Phys: usize;
  kernelStackTop: usize;
  savedRsp: usize;
  ipcMsg: i64;
  ipcSender: i32;
  ipcTarget: i32;
  ticksRun: i32;
  periodUs: i32;
  nextWakeUs: i32;
  deadlineMisses: i32;
  parentPid: i32;
  exitCode: i32;
  waitKind: i32;
  waitArg: i32;
  brkEnd: usize;
  fsBase: usize;
}

export struct PerCpu {
  selfPtr: usize;
  kernelRsp: usize;
  userRsp: usize;
  coreId: i32;
  currentPid: i32;
  tickCount: i32;
  _pad0: i32;
  arenaPtr: usize;
}

export struct SchedState {
  readyMask: i32;
  currentPid: i32;
  tickCount: i32;
  procCount: i32;
  nowUs: i32;
  faulted: i32;
  faultCode: i32;
  _pad0: i32;
  procsPtr: usize;      // MAX_PROCS * sizeof(Process)
  prioHeadPtr: usize;   // MAX_PRIOS * 4 (i32)
  prioTailPtr: usize;   // MAX_PRIOS * 4 (i32)
}

export function schedRequiredBytes(): i32 {
  return sizeof(SchedState) + MAX_PROCS * sizeof(Process) + MAX_PRIOS * 8;
}

export function schedInitAt(memPtr: usize): usize {
  if (memPtr == 0) return 0;
  let st: SchedState = changetype<SchedState>(memPtr);
  let procsBase: usize = memPtr + (sizeof(SchedState) as usize);
  let headBase: usize = procsBase + ((MAX_PROCS * sizeof(Process)) as usize);
  let tailBase: usize = headBase + ((MAX_PRIOS * 4) as usize);

  st.readyMask = 0;
  st.currentPid = -1;
  st.tickCount = 0;
  st.procCount = 0;
  st.nowUs = 0;
  st.faulted = 0;
  st.faultCode = 0;
  st.procsPtr = procsBase;
  st.prioHeadPtr = headBase;
  st.prioTailPtr = tailBase;

  for (let i: i32 = 0; i < MAX_PROCS; i++) {
    let p: Process = changetype<Process>(procsBase + ((i * sizeof(Process)) as usize));
    p.pid = i;
    p.state = PROC_UNUSED;
    p.priority = 0;
    p.nextPid = -1;
    p.pml4Phys = 0;
    p.kernelStackTop = 0;
    p.savedRsp = 0;
    p.ipcMsg = 0 as i64;
    p.ipcSender = -1;
    p.ipcTarget = -1;
    p.ticksRun = 0;
    p.periodUs = 0;
    p.nextWakeUs = 0;
    p.deadlineMisses = 0;
    p.parentPid = -1;
    p.exitCode = 0;
    p.waitKind = WAIT_NONE;
    p.waitArg = 0;
    p.brkEnd = 0;
    p.fsBase = 0;
  }
  for (let prio: i32 = 0; prio < MAX_PRIOS; prio++) {
    store<i32>(headBase + ((prio * 4) as usize), -1);
    store<i32>(tailBase + ((prio * 4) as usize), -1);
  }
  return memPtr;
}

export function schedInit(): usize {
  let mem: usize = alloc(schedRequiredBytes());
  return schedInitAt(mem);
}

export function perCpuInitAt(
  cpuPtr: usize,
  coreId: i32,
  arenaSlotPtr: usize,
  arenaBuf: usize,
  arenaCap: i32
): usize {
  if (cpuPtr == 0) return 0;
  let cpu: PerCpu = changetype<PerCpu>(cpuPtr);
  cpu.selfPtr = cpuPtr;
  cpu.kernelRsp = 0;
  cpu.userRsp = 0;
  cpu.coreId = coreId;
  cpu.currentPid = -1;
  cpu.tickCount = 0;
  cpu.arenaPtr = arenaSlotPtr;
  if (arenaSlotPtr != 0) {
    arenaInitThread(arenaSlotPtr, arenaBuf, arenaCap, coreId);
  }
  return cpuPtr;
}

export function schedProcPtr(schedPtr: usize, pid: i32): usize {
  if (schedPtr == 0 || pid < 0 || pid >= MAX_PROCS) return 0;
  let st: SchedState = changetype<SchedState>(schedPtr);
  return st.procsPtr + ((pid * sizeof(Process)) as usize);
}

function highestPriority(mask: i32): i32 {
  if (mask == 0) return -1;
  let p: i32 = 0;
  let m: i32 = mask;
  if ((m & (0xFFFF0000 as i32)) != 0) { p += 16; m = (m >> 16) & 0xFFFF; }
  if ((m & 0xFF00) != 0) { p += 8; m = m >> 8; }
  if ((m & 0xF0) != 0) { p += 4; m = m >> 4; }
  if ((m & 0x0C) != 0) { p += 2; m = m >> 2; }
  if ((m & 0x02) != 0) { p += 1; }
  return p;
}

function readyEnqueue(st: SchedState, p: Process): void {
  let prio: i32 = p.priority;
  if (prio < 0) prio = 0;
  if (prio >= MAX_PRIOS) prio = MAX_PRIOS - 1;
  p.nextPid = -1;
  let headOff: usize = (prio * 4) as usize;
  let tailPid: i32 = load<i32>(st.prioTailPtr + headOff);
  if (tailPid < 0) {
    store<i32>(st.prioHeadPtr + headOff, p.pid);
    store<i32>(st.prioTailPtr + headOff, p.pid);
  } else {
    let tailProc: Process = changetype<Process>(st.procsPtr + ((tailPid * sizeof(Process)) as usize));
    tailProc.nextPid = p.pid;
    store<i32>(st.prioTailPtr + headOff, p.pid);
  }
  st.readyMask = st.readyMask | (1 << prio);
}

function readyDequeueHighest(st: SchedState): i32 {
  let prio: i32 = highestPriority(st.readyMask);
  if (prio < 0) return -1;
  let headOff: usize = (prio * 4) as usize;
  let pid: i32 = load<i32>(st.prioHeadPtr + headOff);
  if (pid < 0) return -1;
  let p: Process = changetype<Process>(st.procsPtr + ((pid * sizeof(Process)) as usize));
  let nxt: i32 = p.nextPid;
  p.nextPid = -1;
  store<i32>(st.prioHeadPtr + headOff, nxt);
  if (nxt < 0) {
    store<i32>(st.prioTailPtr + headOff, -1);
    st.readyMask = st.readyMask & ~(1 << prio);
  }
  return pid;
}

@isr_safe
export function schedSpawn(schedPtr: usize, prio: i32, pml4Phys: usize, kstackTop: usize): i32 {
  if (schedPtr == 0) return -1;
  let st: SchedState = changetype<SchedState>(schedPtr);
  let clampedPrio: i32 = prio < 0 ? 0 : (prio >= MAX_PRIOS ? MAX_PRIOS - 1 : prio);
  for (let i: i32 = 0; i < MAX_PROCS; i++) {
    let p: Process = changetype<Process>(st.procsPtr + ((i * sizeof(Process)) as usize));
    if (p.state == PROC_UNUSED) {
      p.pid = i;
      p.state = PROC_READY;
      p.priority = clampedPrio;
      p.nextPid = -1;
      p.pml4Phys = pml4Phys;
      p.kernelStackTop = kstackTop;
      p.savedRsp = kstackTop;
      p.ipcMsg = 0 as i64;
      p.ipcSender = -1;
      p.ipcTarget = -1;
      p.ticksRun = 0;
      st.procCount += 1;
      readyEnqueue(st, p);
      return i;
    }
  }
  return -1;
}

@isr_safe
export function schedTick(schedPtr: usize): i32 {
  if (schedPtr == 0) return -1;
  let st: SchedState = changetype<SchedState>(schedPtr);
  if (st.faulted != 0) return -1;
  st.tickCount += 1;

  let curPid: i32 = st.currentPid;
  if (curPid >= 0) {
    let cur: Process = changetype<Process>(st.procsPtr + ((curPid * sizeof(Process)) as usize));
    cur.ticksRun += 1;
    let bestPrio: i32 = highestPriority(st.readyMask);
    // Preempt if a ready process has >= priority (round-robin at equal prio)
    if (cur.state == PROC_RUN && bestPrio >= cur.priority) {
      cur.state = PROC_READY;
      readyEnqueue(st, cur);
      let nxtPid: i32 = readyDequeueHighest(st);
      if (nxtPid >= 0) {
        let nxt: Process = changetype<Process>(st.procsPtr + ((nxtPid * sizeof(Process)) as usize));
        nxt.state = PROC_RUN;
        st.currentPid = nxtPid;
        return nxtPid;
      }
    }
    if (cur.state == PROC_RUN) return curPid;
  }

  let nxtPid: i32 = readyDequeueHighest(st);
  if (nxtPid >= 0) {
    let nxt: Process = changetype<Process>(st.procsPtr + ((nxtPid * sizeof(Process)) as usize));
    nxt.state = PROC_RUN;
    st.currentPid = nxtPid;
    return nxtPid;
  }
  st.currentPid = -1;
  return -1;
}

@isr_safe
export function schedCurrentPid(schedPtr: usize): i32 {
  if (schedPtr == 0) return -1;
  return changetype<SchedState>(schedPtr).currentPid;
}

export function ipcSend(schedPtr: usize, senderPid: i32, targetPid: i32, msg: i64): i32 {
  if (schedPtr == 0 || senderPid < 0 || senderPid >= MAX_PROCS || targetPid < 0 || targetPid >= MAX_PROCS) return -1;
  let st: SchedState = changetype<SchedState>(schedPtr);
  let sender: Process = changetype<Process>(st.procsPtr + ((senderPid * sizeof(Process)) as usize));
  let target: Process = changetype<Process>(st.procsPtr + ((targetPid * sizeof(Process)) as usize));
  if (sender.state == PROC_UNUSED || target.state == PROC_UNUSED) return -1;

  if (target.state == PROC_BLOCK_RECV && (target.ipcTarget == -1 || target.ipcTarget == senderPid)) {
    target.ipcMsg = msg;
    target.ipcSender = senderPid;
    target.ipcTarget = -1;
    target.state = PROC_READY;
    readyEnqueue(st, target);
    return 0;
  }

  sender.ipcMsg = msg;
  sender.ipcTarget = targetPid;
  sender.state = PROC_BLOCK_SEND;
  if (st.currentPid == senderPid) st.currentPid = -1;
  return 1; // sender blocked waiting for receiver
}

export function ipcRecv(schedPtr: usize, recvPid: i32, fromPid: i32): i32 {
  if (schedPtr == 0 || recvPid < 0 || recvPid >= MAX_PROCS) return -1;
  let st: SchedState = changetype<SchedState>(schedPtr);
  let recv: Process = changetype<Process>(st.procsPtr + ((recvPid * sizeof(Process)) as usize));
  if (recv.state == PROC_UNUSED) return -1;

  for (let i: i32 = 0; i < MAX_PROCS; i++) {
    let sp: Process = changetype<Process>(st.procsPtr + ((i * sizeof(Process)) as usize));
    if (sp.state == PROC_BLOCK_SEND && sp.ipcTarget == recvPid && (fromPid < 0 || i == fromPid)) {
      recv.ipcMsg = sp.ipcMsg;
      recv.ipcSender = i;
      sp.ipcTarget = -1;
      sp.state = PROC_READY;
      readyEnqueue(st, sp);
      return 0; // received immediately
    }
  }

  recv.ipcTarget = fromPid;
  recv.state = PROC_BLOCK_RECV;
  if (st.currentPid == recvPid) st.currentPid = -1;
  return 1; // receiver blocked waiting for sender
}

export function sysDispatch(schedPtr: usize, pid: i32, num: i64, a0: i64, a1: i64): i64 {
  if (num == SYS_GETPID) {
    return pid as i64;
  }
  if (num == SYS_YIELD) {
    schedTick(schedPtr);
    return schedCurrentPid(schedPtr) as i64;
  }
  if (num == SYS_IPC_SEND) {
    return ipcSend(schedPtr, pid, a0 as i32, a1) as i64;
  }
  if (num == SYS_IPC_RECV) {
    return ipcRecv(schedPtr, pid, a0 as i32) as i64;
  }
  return -1 as i64;
}

@isr_safe
export function schedSpawnPeriodic(schedPtr: usize, prio: i32, periodUs: i32): i32 {
  if (schedPtr == 0 || periodUs <= 0) return -1;
  let pid: i32 = schedSpawn(schedPtr, prio, 0, 0);
  if (pid < 0) return -1;
  let st: SchedState = changetype<SchedState>(schedPtr);
  let p: Process = changetype<Process>(st.procsPtr + ((pid * sizeof(Process)) as usize));
  p.periodUs = periodUs;
  p.nextWakeUs = st.nowUs + periodUs;
  p.deadlineMisses = 0;
  return pid;
}

@isr_safe
export function schedSleepUntilPeriod(schedPtr: usize, pid: i32): void {
  if (schedPtr == 0 || pid < 0 || pid >= MAX_PROCS) return;
  let st: SchedState = changetype<SchedState>(schedPtr);
  let p: Process = changetype<Process>(st.procsPtr + ((pid * sizeof(Process)) as usize));
  if (p.state == PROC_UNUSED) return;
  p.state = PROC_SLEEP;
  if (st.currentPid == pid) st.currentPid = -1;
}

@isr_safe
export function schedAdvanceUs(schedPtr: usize, deltaUs: i32): i32 {
  if (schedPtr == 0) return -1;
  let st: SchedState = changetype<SchedState>(schedPtr);
  if (st.faulted != 0) return -1;
  if (deltaUs > 0) st.nowUs += deltaUs;
  for (let i: i32 = 0; i < MAX_PROCS; i++) {
    let p: Process = changetype<Process>(st.procsPtr + ((i * sizeof(Process)) as usize));
    if (p.state != PROC_UNUSED && p.periodUs > 0 && st.nowUs >= p.nextWakeUs) {
      if (p.state == PROC_READY || p.state == PROC_RUN) {
        p.deadlineMisses += 1;
      } else if (p.state == PROC_SLEEP) {
        p.state = PROC_READY;
        readyEnqueue(st, p);
      }
      while (st.nowUs >= p.nextWakeUs) {
        p.nextWakeUs += p.periodUs;
      }
    }
  }
  return schedTick(schedPtr);
}

@isr_safe
export function schedTriggerFault(schedPtr: usize, code: i32): void {
  if (schedPtr == 0) return;
  let st: SchedState = changetype<SchedState>(schedPtr);
  st.faulted = 1;
  st.faultCode = code;
  st.currentPid = -1;
}

@isr_safe
export function schedIsFaulted(schedPtr: usize): i32 {
  if (schedPtr == 0) return 0;
  return changetype<SchedState>(schedPtr).faulted;
}

@isr_safe
export function schedFaultCode(schedPtr: usize): i32 {
  if (schedPtr == 0) return 0;
  return changetype<SchedState>(schedPtr).faultCode;
}

@isr_safe
export function schedBlockOn(schedPtr: usize, pid: i32, waitKind: i32, waitArg: i32): void {
  if (schedPtr == 0 || pid < 0 || pid >= MAX_PROCS) return;
  let st: SchedState = changetype<SchedState>(schedPtr);
  let p: Process = changetype<Process>(st.procsPtr + ((pid * sizeof(Process)) as usize));
  if (p.state == PROC_UNUSED) return;
  p.state = PROC_SLEEP;
  p.waitKind = waitKind;
  p.waitArg = waitArg;
  if (st.currentPid == pid) st.currentPid = -1;
}

@isr_safe
export function schedWakeAll(schedPtr: usize, waitKind: i32, waitArg: i32): i32 {
  if (schedPtr == 0) return 0;
  let st: SchedState = changetype<SchedState>(schedPtr);
  let woken: i32 = 0;
  for (let i: i32 = 0; i < MAX_PROCS; i++) {
    let p: Process = changetype<Process>(st.procsPtr + ((i * sizeof(Process)) as usize));
    if (p.state == PROC_SLEEP && p.waitKind == waitKind && (waitArg < 0 || p.waitArg == waitArg)) {
      p.waitKind = WAIT_NONE;
      p.waitArg = 0;
      p.state = PROC_READY;
      readyEnqueue(st, p);
      woken += 1;
    }
  }
  return woken;
}

@isr_safe
export function schedExitProc(schedPtr: usize, pid: i32, code: i32): void {
  if (schedPtr == 0 || pid < 0 || pid >= MAX_PROCS) return;
  let st: SchedState = changetype<SchedState>(schedPtr);
  let p: Process = changetype<Process>(st.procsPtr + ((pid * sizeof(Process)) as usize));
  p.state = PROC_ZOMBIE;
  p.exitCode = code;
  if (st.currentPid == pid) st.currentPid = -1;
  if (p.parentPid >= 0) {
    schedWakeAll(schedPtr, WAIT_CHILD, p.parentPid);
  }
}

@isr_safe
export function schedReapChild(schedPtr: usize, parentPid: i32, targetPid: i32, outStatusPtr: usize): i32 {
  if (schedPtr == 0) return -1;
  let st: SchedState = changetype<SchedState>(schedPtr);
  let hasChild: bool = false;
  for (let i: i32 = 0; i < MAX_PROCS; i++) {
    let p: Process = changetype<Process>(st.procsPtr + ((i * sizeof(Process)) as usize));
    if (p.state == PROC_UNUSED || p.parentPid != parentPid) continue;
    if (targetPid > 0 && p.pid != targetPid) continue;
    hasChild = true;
    if (p.state == PROC_ZOMBIE) {
      if (outStatusPtr != 0) {
        store<i32>(outStatusPtr, (p.exitCode & 0xFF) << 8);
      }
      let rpid: i32 = p.pid;
      p.state = PROC_UNUSED;
      p.parentPid = -1;
      p.pml4Phys = 0;
      p.savedRsp = 0;
      return rpid;
    }
  }
  return hasChild ? 0 : -1;
}
