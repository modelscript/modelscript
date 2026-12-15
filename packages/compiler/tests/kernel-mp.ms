// SPDX-License-Identifier: AGPL-3.0-or-later
// Dual-target (WebAssembly + Bare-Metal x86-64 Multiboot1) RTOS Multi-Process Kernel Demo.
import { alloc, arenaAllocThread, host_print, ThreadArena } from "../stage0/arena";
import { spscLen, spscPopI64, spscPushI64, spscRingNew } from "../std/sys/rtos/ringbuf";
import {
  PerCpu,
  perCpuInitAt,
  Process,
  schedCurrentPid,
  schedInit,
  schedProcPtr,
  schedSpawn,
  schedTick,
  SYS_GETPID,
  SYS_IPC_RECV,
  SYS_IPC_SEND,
  SYS_YIELD,
  sysDispatch,
} from "../std/sys/rtos/sched";
import {
  lookupPage4K,
  mapPage4K,
  physPoolAlloc4K,
  physPoolInit,
  PhysPagePool,
  pteAddrMask,
  PTE_USER,
  PTE_WRITABLE,
  serialInit,
  serialWrite,
} from "../std/sys/rtos/x86_mmio";

let gSched: usize = 0;

export fn kernelOnTick(): i32 {
  return schedTick(gSched);
}

export fn kernelSyscall(pid: i32, num: i64, a0: i64, a1: i64): i64 {
  return sysDispatch(gSched, pid, num, a0, a1);
}

export fn kernelMain(): i32 {
  // 1. Per-CPU state & ThreadArena initialization
  let cpuPtr: usize = alloc(sizeof(PerCpu));
  let arenaSlot: usize = alloc(sizeof(ThreadArena));
  let arenaBuf: usize = alloc(4096);
  perCpuInitAt(cpuPtr, 0, arenaSlot, arenaBuf, 4096);
  let scratch: usize = arenaAllocThread(changetype<PerCpu>(cpuPtr).arenaPtr, 64);
  if (scratch == 0) return 1;

  // 2. Per-process 4-level x86-64 virtual address isolation (PML4 tables)
  let poolPtr: usize = alloc(sizeof(PhysPagePool));
  let memArena: usize = alloc(65536);
  physPoolInit(poolPtr, memArena, 65536);
  let pml4A: usize = physPoolAlloc4K(poolPtr);
  let pml4B: usize = physPoolAlloc4K(poolPtr);
  if (pml4A == 0 || pml4B == 0 || pml4A == pml4B) return 2;

  let vaddr: i64 = 0x400000 as i64;
  let physA: i64 = 0x200000 as i64;
  let physB: i64 = 0x300000 as i64;
  if (mapPage4K(pml4A, vaddr, physA, PTE_USER, poolPtr) != 0) return 3;
  if (mapPage4K(pml4B, vaddr, physB, PTE_USER | PTE_WRITABLE, poolPtr) != 0) return 4;

  let mask: i64 = pteAddrMask();
  let pteA: i64 = lookupPage4K(pml4A, vaddr);
  let pteB: i64 = lookupPage4K(pml4B, vaddr);
  if ((pteA & mask) != physA) return 5;
  if ((pteB & mask) != physB) return 6;
  if ((pteA & PTE_WRITABLE) != (0 as i64)) return 7;
  if ((pteB & PTE_WRITABLE) == (0 as i64)) return 8;

  // 3. O(1) priority scheduler & synchronous IPC between two isolated processes
  gSched = schedInit();
  let pidProducer: i32 = schedSpawn(gSched, 2, pml4A, scratch);
  let pidConsumer: i32 = schedSpawn(gSched, 3, pml4B, scratch);
  if (pidProducer != 0 || pidConsumer != 1) return 9;

  // Tick 1: higher-priority consumer (prio 3) is scheduled
  if (kernelOnTick() != pidConsumer) return 10;

  // Consumer blocks waiting for IPC message
  if (kernelSyscall(pidConsumer, SYS_IPC_RECV, -1 as i64, 0 as i64) != (1 as i64)) return 11;

  // Tick 2: producer (prio 2) is scheduled
  if (kernelOnTick() != pidProducer) return 12;
  if (kernelSyscall(pidProducer, SYS_GETPID, 0 as i64, 0 as i64) != (pidProducer as i64)) return 13;

  // Producer sends 0xCAFE to consumer, waking consumer immediately
  if (kernelSyscall(pidProducer, SYS_IPC_SEND, pidConsumer as i64, 0xCAFE as i64) != (0 as i64)) return 14;
  let consProc: Process = changetype<Process>(schedProcPtr(gSched, pidConsumer));
  if (consProc.ipcMsg != (0xCAFE as i64) || consProc.ipcSender != pidProducer) return 15;

  // Yield: higher-priority consumer preempts producer
  let nextPid: i32 = kernelSyscall(pidProducer, SYS_YIELD, 0 as i64, 0 as i64) as i32;
  if (nextPid != pidConsumer || schedCurrentPid(gSched) != pidConsumer) return 16;

  // 4. Lock-free SPSC ring transfer
  let ring: usize = spscRingNew(8);
  if (!spscPushI64(ring, 0x123456 as i64)) return 17;
  if (!spscPushI64(ring, 0x789ABC as i64)) return 18;
  if (spscLen(ring) != 2) return 19;

  let outPtr: ptr<i64> = alloc(8) as ptr<i64>;
  if (!spscPopI64(ring, outPtr) || outPtr[0] != (0x123456 as i64)) return 20;
  if (!spscPopI64(ring, outPtr) || outPtr[0] != (0x789ABC as i64)) return 21;
  if (spscLen(ring) != 0) return 22;

  return 0;
}

export fn main(): i32 {
  let rc: i32 = kernelMain();
  if (rc != 0) return rc;

  if (rdtsc() != (0 as i64)) {
    serialInit();
    serialWrite("MSX-KERNEL-X64 OK\n" as usize, 18);
  } else {
    host_print("MSX-KERNEL-WASM OK\n" as usize, 19);
  }
  return 0;
}
