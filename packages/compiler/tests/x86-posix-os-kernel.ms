// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 POSIX-like OS kernel verification:
//   1. ACPI MADT parsing (cpuCount >= 2, IOAPIC discovery) & live external IRQ via IOAPIC (COM1 IRQ 4 -> vector 0x24)
//   2. VirtIO-Blk legacy PCI DMA + FAT32 filesystem mount & VFS FD table / POSIX pipe()
//   3. VirtIO-Net legacy PCI DMA + live Ethernet/ARP reply from QEMU SLIRP gateway (10.0.2.2) + UDP checksum round-trip
//   4. Ring-3 ELF64 PT_LOAD user shell performing open/read/pipe/write/close/exit over syscall/sysretq + persistent disk write
import { alloc, arenaInit } from "../stage0/arena";
import { serialInit, serialWrite } from "../std/sys/rtos/x86_mmio";
import { idtLoad, idtSetGate } from "../std/sys/rtos/x86_idt";
import { pmmAllocPage, pmmInit, vmmCloneKernelPml4, vmmMapPage4k } from "../std/sys/mp/vmm";
import { buildInitialTrapFrame, elf64LoadSegments } from "../std/sys/mp/elf_loader";
import {
  gdtInstallFull64,
  IA32_KERNEL_GS_BASE,
  LAPIC_BASE,
  lapicEnable,
  lapicEoi,
  perCpuInstallGs,
  x86InitSyscallMsrs,
} from "../std/sys/rtos/x86_smp";
import { AcpiInfo, acpiParseMadt, ioapicRouteIrq, picMaskAll } from "../std/sys/rtos/acpi_ioapic";
import { virtioPciFindDevice, VirtqRing } from "../std/sys/drv/virtio";
import { VirtioBlkDev, virtioBlkInit } from "../std/sys/drv/virtio_blk";
import { Fat32Fs, fat32Mount, fat32ReadFile } from "../std/fs/fat32";
import { vfsClose, vfsInit, vfsOpen, vfsPipe, vfsRead, vfsWrite, VfsState } from "../std/fs/vfs";
import { VirtioNetDev, virtioNetInit, virtioNetPollRecv, virtioNetSendFrame } from "../std/sys/drv/virtio_net";
import { netBuildArpRequest, netBuildUdpPacket, netIsArpReplyFrom, netParseUdpPayload } from "../std/net/netstack";

let gIoapicHitsPtr: usize = 0;
let gKernelFrame: usize = 0;
let gUserFrame: usize = 0;
let gUserExitVal: i64 = -1;
let gVfsPtr: usize = 0;
let gNetOk: i32 = 0;

@interrupt(0x24)
fn com1IoapicIsr(): void {
  // Mask COM1 THRE IRQ and read IIR so level/edge does not re-trigger
  outb(0x3F9, 0 as u8);
  let iir: i32 = inb(0x3FA);
  let cur: i32 = volatileLoad<i32>(gIoapicHitsPtr);
  volatileStore<i32>(gIoapicHitsPtr, cur + 1);
  ioBarrier();
  lapicEoi();
}

@interrupt
fn dropToUserIsr(frame: usize): usize {
  gKernelFrame = frame;
  return gUserFrame;
}

@interrupt
fn exitUserIsr(frame: usize): usize {
  return gKernelFrame;
}

@syscall_entry
fn posixSyscall(sysno: i64, arg1: i64, arg2: i64, arg3: i64): i64 {
  if (sysno == (0 as i64)) {
    return vfsRead(gVfsPtr, arg1 as i32, arg2 as usize, arg3 as i32) as i64;
  }
  if (sysno == (1 as i64)) {
    return vfsWrite(gVfsPtr, arg1 as i32, arg2 as usize, arg3 as i32) as i64;
  }
  if (sysno == (2 as i64)) {
    return vfsOpen(gVfsPtr, arg1 as usize, arg2 as i32) as i64;
  }
  if (sysno == (3 as i64)) {
    return vfsClose(gVfsPtr, arg1 as i32) as i64;
  }
  if (sysno == (22 as i64)) {
    return vfsPipe(gVfsPtr, arg1 as usize) as i64;
  }
  if (sysno == (40 as i64)) {
    return gNetOk as i64;
  }
  if (sysno == (60 as i64)) {
    gUserExitVal = arg1;
    return 0 as i64;
  }
  return -1 as i64;
}

function storeStr(dst: usize, s: ptr<u8>, len: i32): void {
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), load<u8>((s as usize) + (i as usize)));
  }
}

function memEqStr(buf: usize, s: ptr<u8>, len: i32): bool {
  for (let i: i32 = 0; i < len; i++) {
    if (load<u8>(buf + (i as usize)) != load<u8>((s as usize) + (i as usize))) return false;
  }
  return true;
}

function emitU32Le(buf: usize, pos: usize, v: i32): usize {
  store<i32>(buf + pos, v);
  return pos + (4 as usize);
}

function buildPosixShellElf64(buf: usize): void {
  for (let i: i32 = 0; i < 512; i++) {
    store<u8>(buf + (i as usize), 0 as u8);
  }
  // ELF64 header
  store<u8>(buf + 0, 0x7F as u8);
  store<u8>(buf + 1, 0x45 as u8); // 'E'
  store<u8>(buf + 2, 0x4C as u8); // 'L'
  store<u8>(buf + 3, 0x46 as u8); // 'F'
  store<u8>(buf + 4, 2 as u8);    // ELFCLASS64
  store<u8>(buf + 5, 1 as u8);    // ELFDATA2LSB
  store<u8>(buf + 6, 1 as u8);    // EV_CURRENT
  store<u8>(buf + 16, 2 as u8);   // ET_EXEC
  store<u8>(buf + 18, 62 as u8);  // EM_X86_64
  store<i32>(buf + 20, 1);        // e_version
  store<i64>(buf + 24, 0x00800000 as i64); // e_entry
  store<i64>(buf + 32, 64 as i64);         // e_phoff
  store<u8>(buf + 52, 64 as u8);           // e_ehsize
  store<u8>(buf + 54, 56 as u8);           // e_phentsize
  store<u8>(buf + 56, 1 as u8);            // e_phnum

  // PT_LOAD program header at offset 64 (code at offset 128, up to 384 bytes)
  let ph: usize = buf + 64;
  store<i32>(ph + 0, 1);                   // PT_LOAD
  store<i32>(ph + 4, 7);                   // PF_R | PF_W | PF_X
  store<i64>(ph + 8, 128 as i64);          // p_offset
  store<i64>(ph + 16, 0x00800000 as i64);  // p_vaddr
  store<i64>(ph + 24, 0x00800000 as i64);  // p_paddr
  store<i64>(ph + 32, 320 as i64);         // p_filesz
  store<i64>(ph + 40, 320 as i64);         // p_memsz
  store<i64>(ph + 48, 4096 as i64);        // p_align

  // User data page is mapped at 0x00820000:
  //   0x00820000: "HELLO   TXT"
  //   0x00820010: "OUT     TXT"
  //   0x00820020: "MSX-PIPE"
  //   0x00820030: "MSX-RING3-DISK"
  //   0x00820100: fds[0] (i32), 0x00820104: fds[1] (i32)
  //   0x00820140: readBuf1 (file content)
  //   0x00820180: readBuf2 (pipe content)
  //   0x008201C0: readLen1 (i32)
  //   0x008201C4: pipeReadLen (i32)
  //   0x008201C8: netOkVal (i32)
  let c: usize = buf + 128;
  let o: usize = 0;

  // 1. fd = open(0x00820000, 0); mov r12, rax
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 2);
  store<u8>(c + o, 0xBF as u8); o += 1; o = emitU32Le(c, o, 0x00820000);
  store<u8>(c + o, 0x31 as u8); o += 1; store<u8>(c + o, 0xF6 as u8); o += 1; // xor esi, esi
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1; // syscall
  store<u8>(c + o, 0x49 as u8); o += 1; store<u8>(c + o, 0x89 as u8); o += 1; store<u8>(c + o, 0xC4 as u8); o += 1; // mov r12, rax

  // 2. read(r12, 0x00820140, 12); mov [0x008201C0], eax
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 0);
  store<u8>(c + o, 0x4C as u8); o += 1; store<u8>(c + o, 0x89 as u8); o += 1; store<u8>(c + o, 0xE7 as u8); o += 1; // mov rdi, r12
  store<u8>(c + o, 0xBE as u8); o += 1; o = emitU32Le(c, o, 0x00820140);
  store<u8>(c + o, 0xBA as u8); o += 1; o = emitU32Le(c, o, 12);
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1; // syscall
  store<u8>(c + o, 0x89 as u8); o += 1; store<u8>(c + o, 0x04 as u8); o += 1; store<u8>(c + o, 0x25 as u8); o += 1; o = emitU32Le(c, o, 0x008201C0);

  // 3. close(r12)
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 3);
  store<u8>(c + o, 0x4C as u8); o += 1; store<u8>(c + o, 0x89 as u8); o += 1; store<u8>(c + o, 0xE7 as u8); o += 1;
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1;

  // 4. pipe(0x00820100)
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 22);
  store<u8>(c + o, 0xBF as u8); o += 1; o = emitU32Le(c, o, 0x00820100);
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1;

  // 5. write([0x00820104], 0x00820020, 8)
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 1);
  store<u8>(c + o, 0x8B as u8); o += 1; store<u8>(c + o, 0x3C as u8); o += 1; store<u8>(c + o, 0x25 as u8); o += 1; o = emitU32Le(c, o, 0x00820104); // mov edi, [0x00820104]
  store<u8>(c + o, 0xBE as u8); o += 1; o = emitU32Le(c, o, 0x00820020);
  store<u8>(c + o, 0xBA as u8); o += 1; o = emitU32Le(c, o, 8);
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1;

  // 6. read([0x00820100], 0x00820180, 8); mov [0x008201C4], eax
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 0);
  store<u8>(c + o, 0x8B as u8); o += 1; store<u8>(c + o, 0x3C as u8); o += 1; store<u8>(c + o, 0x25 as u8); o += 1; o = emitU32Le(c, o, 0x00820100);
  store<u8>(c + o, 0xBE as u8); o += 1; o = emitU32Le(c, o, 0x00820180);
  store<u8>(c + o, 0xBA as u8); o += 1; o = emitU32Le(c, o, 8);
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1;
  store<u8>(c + o, 0x89 as u8); o += 1; store<u8>(c + o, 0x04 as u8); o += 1; store<u8>(c + o, 0x25 as u8); o += 1; o = emitU32Le(c, o, 0x008201C4);

  // 7. close(fds[0]); close(fds[1])
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 3);
  store<u8>(c + o, 0x8B as u8); o += 1; store<u8>(c + o, 0x3C as u8); o += 1; store<u8>(c + o, 0x25 as u8); o += 1; o = emitU32Le(c, o, 0x00820100);
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1;
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 3);
  store<u8>(c + o, 0x8B as u8); o += 1; store<u8>(c + o, 0x3C as u8); o += 1; store<u8>(c + o, 0x25 as u8); o += 1; o = emitU32Le(c, o, 0x00820104);
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1;

  // 8. wfd = open(0x00820010, 1); mov r14, rax
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 2);
  store<u8>(c + o, 0xBF as u8); o += 1; o = emitU32Le(c, o, 0x00820010);
  store<u8>(c + o, 0xBE as u8); o += 1; o = emitU32Le(c, o, 1);
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1;
  store<u8>(c + o, 0x49 as u8); o += 1; store<u8>(c + o, 0x89 as u8); o += 1; store<u8>(c + o, 0xC6 as u8); o += 1; // mov r14, rax

  // 9. write(r14, 0x00820030, 14)
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 1);
  store<u8>(c + o, 0x4C as u8); o += 1; store<u8>(c + o, 0x89 as u8); o += 1; store<u8>(c + o, 0xF7 as u8); o += 1; // mov rdi, r14
  store<u8>(c + o, 0xBE as u8); o += 1; o = emitU32Le(c, o, 0x00820030);
  store<u8>(c + o, 0xBA as u8); o += 1; o = emitU32Le(c, o, 14);
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1;

  // 10. close(r14)
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 3);
  store<u8>(c + o, 0x4C as u8); o += 1; store<u8>(c + o, 0x89 as u8); o += 1; store<u8>(c + o, 0xF7 as u8); o += 1;
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1;

  // 11. syscall(40) -> [0x008201C8]
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 40);
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1;
  store<u8>(c + o, 0x89 as u8); o += 1; store<u8>(c + o, 0x04 as u8); o += 1; store<u8>(c + o, 0x25 as u8); o += 1; o = emitU32Le(c, o, 0x008201C8);

  // 12. exit(77); int 0x22
  store<u8>(c + o, 0xB8 as u8); o += 1; o = emitU32Le(c, o, 60);
  store<u8>(c + o, 0xBF as u8); o += 1; o = emitU32Le(c, o, 77);
  store<u8>(c + o, 0x0F as u8); o += 1; store<u8>(c + o, 0x05 as u8); o += 1;
  store<u8>(c + o, 0xCD as u8); o += 1; store<u8>(c + o, 0x22 as u8); o += 1;
}

export fn main(): i32 {
  arenaInit(32);
  serialInit();
  picMaskAll();

  let kPml4: usize = readCr3() as usize;
  pmmInit(0x00400000 as usize, 1024);

  // Map LAPIC MMIO page (0xFEE00000) before LAPIC access or user cloning
  vmmMapPage4k(kPml4, LAPIC_BASE, LAPIC_BASE, 0x13 as i64);

  // Install full 64-bit GDT + TSS64
  let tssRsp0Page: usize = pmmAllocPage();
  let gdtBuf: usize = alloc(64);
  let gdtrBuf: usize = alloc(16);
  let tssBuf: usize = alloc(128);
  gdtInstallFull64(gdtBuf, gdtrBuf, tssBuf, tssRsp0Page + 4096);

  // Install IDT (0x24 = COM1 IOAPIC external IRQ, 0x21 = dropToUser, 0x22 = exitUser DPL=3)
  let idt: usize = pmmAllocPage();
  let idtr: usize = alloc(16);
  idtSetGate(idt, 0x24, fnAddr(com1IoapicIsr), 0x8E as u8);
  idtSetGate(idt, 0x21, fnAddr(dropToUserIsr), 0x8E as u8);
  idtSetGate(idt, 0x22, fnAddr(exitUserIsr), 0xEE as u8);
  idtLoad(idtr, idt, 4095);

  lapicEnable();

  // 1. Parse ACPI MADT & verify live external COM1 IRQ 4 via IOAPIC
  let acpiBuf: usize = alloc(sizeof(AcpiInfo));
  if (acpiParseMadt(acpiBuf) != 1) return 1;
  let acpi: AcpiInfo = changetype<AcpiInfo>(acpiBuf);
  if (acpi.cpuCount < 2 || acpi.ioapicBase == 0) return 2;
  vmmMapPage4k(kPml4, acpi.ioapicBase, acpi.ioapicBase, 0x13 as i64);

  gIoapicHitsPtr = alloc(8);
  volatileStore<i32>(gIoapicHitsPtr, 0);
  ioapicRouteIrq(acpi.ioapicBase, 4, 0x24, 0);
  outb(0x3FC, 0x0B as u8); // DTR | RTS | OUT2 (enables COM1 IRQ line to IOAPIC)
  outb(0x3F9, 0x02 as u8); // Enable THRE IRQ
  sti();
  let irqOk: i32 = 0;
  for (let w: i32 = 0; w < 5000000; w++) {
    if (volatileLoad<i32>(gIoapicHitsPtr) >= 1) {
      irqOk = 1;
      break;
    }
    ioBarrier();
  }
  cli();
  outb(0x3F9, 0x00 as u8);
  if (irqOk != 1) return 3;

  // 2. VirtIO-Blk (0x1001) + FAT32 mount + VFS init
  let blkSlot: i32 = virtioPciFindDevice(0x1001);
  if (blkSlot < 0) return 4;
  let blkDev: usize = alloc(sizeof(VirtioBlkDev));
  let blkRing: usize = alloc(sizeof(VirtqRing));
  let rawBlkQ: usize = alloc(24576);
  let blkQMem: usize = (rawBlkQ + (4095 as usize)) & ~(4095 as usize);
  let blkScratch: usize = alloc(64);
  if (virtioBlkInit(blkDev, blkSlot, blkRing, blkQMem, blkScratch) != 0) return 5;

  let fatFs: usize = alloc(sizeof(Fat32Fs));
  let fatSecBuf: usize = alloc(512);
  if (fat32Mount(fatFs, blkDev, fatSecBuf) != 0) return 6;

  gVfsPtr = alloc(sizeof(VfsState));
  let vfsScratch: usize = alloc(4096);
  vfsInit(gVfsPtr, fatFs, vfsScratch);

  // 3. VirtIO-Net (0x1000) + live QEMU SLIRP ARP reply (10.0.2.2) + UDP packet round-trip
  let netSlot: i32 = virtioPciFindDevice(0x1000);
  if (netSlot < 0) return 7;
  let netDev: usize = alloc(sizeof(VirtioNetDev));
  let rxRing: usize = alloc(sizeof(VirtqRing));
  let txRing: usize = alloc(sizeof(VirtqRing));
  let rawRxQ: usize = alloc(24576);
  let rxQMem: usize = (rawRxQ + (4095 as usize)) & ~(4095 as usize);
  let rawTxQ: usize = alloc(24576);
  let txQMem: usize = (rawTxQ + (4095 as usize)) & ~(4095 as usize);
  let netRxBuf: usize = alloc(2048);
  let netTxBuf: usize = alloc(2048);
  if (virtioNetInit(netDev, netSlot, rxRing, txRing, rxQMem, txQMem, netRxBuf, netTxBuf) != 0) return 8;

  let nd: VirtioNetDev = changetype<VirtioNetDev>(netDev);
  let srcMac: usize = alloc(8);
  store<u8>(srcMac + 0, nd.mac0);
  store<u8>(srcMac + 1, nd.mac1);
  store<u8>(srcMac + 2, nd.mac2);
  store<u8>(srcMac + 3, nd.mac3);
  store<u8>(srcMac + 4, nd.mac4);
  store<u8>(srcMac + 5, nd.mac5);

  let arpTx: usize = alloc(64);
  let arpRx: usize = alloc(1600);
  let arpLen: i32 = netBuildArpRequest(arpTx, srcMac, 0x0A00020F, 0x0A000202);
  let arpOk: i32 = 0;
  for (let attempt: i32 = 0; attempt < 4; attempt++) {
    virtioNetSendFrame(netDev, arpTx, arpLen);
    for (let p: i32 = 0; p < 500000; p++) {
      let rLen: i32 = virtioNetPollRecv(netDev, arpRx, 1600);
      if (rLen > 0 && netIsArpReplyFrom(arpRx, rLen, 0x0A000202) == 1) {
        arpOk = 1;
        break;
      }
      ioBarrier();
    }
    if (arpOk == 1) break;
  }

  let dstMac: usize = alloc(8);
  for (let m: i32 = 0; m < 6; m++) store<u8>(dstMac + (m as usize), 0xFF as u8);
  let udpTx: usize = alloc(128);
  let udpPayIn: usize = alloc(16);
  storeStr(udpPayIn, "MSX-UDP" as ptr<u8>, 7);
  let udpLen: i32 = netBuildUdpPacket(udpTx, srcMac, dstMac, 0x0A00020F, 0x0A000202, 1234, 8080, udpPayIn, 7);
  let outPortPtr: usize = alloc(8);
  let outPayPtr: usize = alloc(32);
  let parsedUdpLen: i32 = netParseUdpPayload(udpTx, udpLen, outPortPtr, outPayPtr);
  let udpOk: i32 = (parsedUdpLen == 7 && load<i32>(outPortPtr) == 8080 && memEqStr(outPayPtr, "MSX-UDP" as ptr<u8>, 7)) ? 1 : 0;

  if (arpOk != 1) return 9;
  if (udpOk != 1) return 10;
  gNetOk = 1;

  // 4. Ring-3 ELF64 POSIX Shell over syscall/sysretq
  let elfBuf: usize = alloc(512);
  buildPosixShellElf64(elfBuf);
  let userPml4: usize = vmmCloneKernelPml4(kPml4);
  let userEntry: usize = elf64LoadSegments(elfBuf, 512, userPml4);
  if (userEntry != (0x00800000 as usize)) return 11;

  let userStackPhys: usize = pmmAllocPage();
  vmmMapPage4k(userPml4, 0x00810000 as usize, userStackPhys, 0x07 as i64);

  let userDataPhys: usize = pmmAllocPage();
  vmmMapPage4k(userPml4, 0x00820000 as usize, userDataPhys, 0x07 as i64);
  storeStr(userDataPhys + 0x00, "HELLO   TXT" as ptr<u8>, 11);
  storeStr(userDataPhys + 0x10, "OUT     TXT" as ptr<u8>, 11);
  storeStr(userDataPhys + 0x20, "MSX-PIPE" as ptr<u8>, 8);
  storeStr(userDataPhys + 0x30, "MSX-RING3-DISK" as ptr<u8>, 14);

  let kSyscallStack: usize = pmmAllocPage();
  let cpu0PerCpu: usize = alloc(64);
  store<i64>(cpu0PerCpu + 0, (kSyscallStack + 4096) as i64);
  store<i64>(cpu0PerCpu + 8, 0 as i64);
  perCpuInstallGs(0);
  wrmsr(IA32_KERNEL_GS_BASE, cpu0PerCpu as i64);
  x86InitSyscallMsrs(fnAddr(posixSyscall));

  let userDropStack: usize = pmmAllocPage();
  gUserFrame = buildInitialTrapFrame(userDropStack + 4096, userEntry, 0x00811000 as usize, 1);

  writeCr3(userPml4 as i64);
  intTrigger(0x21);
  writeCr3(kPml4 as i64);

  if (gUserExitVal != (77 as i64)) return 12;
  if (load<i32>(userDataPhys + 0x1C0) != 12) return 13;
  if (load<i32>(userDataPhys + 0x1C4) != 8) return 14;
  if (load<i32>(userDataPhys + 0x1C8) != 1) return 15;
  if (!memEqStr(userDataPhys + 0x140, "MSX-FAT32-OK" as ptr<u8>, 12)) return 16;
  if (!memEqStr(userDataPhys + 0x180, "MSX-PIPE" as ptr<u8>, 8)) return 17;

  // Verify OUT     TXT was persisted on VirtIO-Blk FAT32
  let diskVerifyBuf: usize = alloc(64);
  let outName: usize = alloc(16);
  storeStr(outName, "OUT     TXT" as ptr<u8>, 11);
  let readOutLen: i32 = fat32ReadFile(fatFs, outName, diskVerifyBuf, 64);
  if (readOutLen != 14) return 18;
  if (!memEqStr(diskVerifyBuf, "MSX-RING3-DISK" as ptr<u8>, 14)) return 19;

  serialWrite("MSX-X64-POSIX-OS OK\n" as usize, 20);
  return 0;
}
