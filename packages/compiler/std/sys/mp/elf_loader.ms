// SPDX-License-Identifier: AGPL-3.0-or-later
// ELF64 header validator, PT_LOAD segment mapper, and initial x86-64 iretq TrapFrame builder.
import { pmmAllocPage, vmmMapPage4k } from "./vmm";

export function elf64Validate(buf: usize, len: i32): i32 {
  if (buf == 0 || len < 64) return 0;
  if (
    load<u8>(buf + 0) != (0x7F as u8) ||
    load<u8>(buf + 1) != (0x45 as u8) || // 'E'
    load<u8>(buf + 2) != (0x4C as u8) || // 'L'
    load<u8>(buf + 3) != (0x46 as u8)    // 'F'
  ) {
    return 0;
  }
  if (load<u8>(buf + 4) != (2 as u8)) return 0; // EI_CLASS == ELFCLASS64
  if (load<u8>(buf + 18) != (62 as u8) || load<u8>(buf + 19) != (0 as u8)) return 0; // e_machine == EM_X86_64
  return 1;
}

export function elf64EntryPoint(buf: usize): i64 {
  if (buf == 0) return 0 as i64;
  return load<i64>(buf + 24);
}

export function elf64LoadSegments(buf: usize, len: i32, pml4: usize): usize {
  if (elf64Validate(buf, len) == 0 || pml4 == 0) return 0;
  let entry: usize = load<i64>(buf + 24) as usize;
  let phoff: i64 = load<i64>(buf + 32);
  let phentsize: i32 = (load<u8>(buf + 54) as i32) | ((load<u8>(buf + 55) as i32) << 8);
  let phnum: i32 = (load<u8>(buf + 56) as i32) | ((load<u8>(buf + 57) as i32) << 8);
  if (phoff <= 0 || phentsize < 56) return 0;

  for (let i: i32 = 0; i < phnum; i++) {
    let offI: i32 = (phoff as i32) + i * phentsize;
    if (offI < 0 || offI + 56 > len) break;
    let ph: usize = buf + (offI as usize);
    let pType: i32 = load<i32>(ph + 0);
    if (pType != 1) continue; // PT_LOAD

    let pOffset: i64 = load<i64>(ph + 8);
    let pVaddr: i64 = load<i64>(ph + 16);
    let pFilesz: i64 = load<i64>(ph + 32);
    let pMemsz: i64 = load<i64>(ph + 40);
    if (pMemsz <= 0) continue;

    let pageVa: i64 = pVaddr & ~(4095 as i64);
    let segEnd: i64 = pVaddr + pMemsz;
    let fileEnd: i64 = pVaddr + pFilesz;
    while (pageVa < segEnd) {
      let physPage: usize = pmmAllocPage();
      if (physPage == 0) return 0;
      let pageEnd: i64 = pageVa + (4096 as i64);
      let copyStart: i64 = pageVa > pVaddr ? pageVa : pVaddr;
      let copyEnd: i64 = pageEnd < fileEnd ? pageEnd : fileEnd;
      if (copyEnd > copyStart) {
        let dstOff: usize = (copyStart - pageVa) as usize;
        let srcOff: i64 = pOffset + (copyStart - pVaddr);
        let count: i64 = copyEnd - copyStart;
        if (srcOff >= 0 && srcOff + count <= (len as i64)) {
          let srcPtr: usize = buf + (srcOff as usize);
          let dstPtr: usize = physPage + dstOff;
          let cntI: i32 = count as i32;
          for (let bi: i32 = 0; bi < cntI; bi++) {
            store<u8>(dstPtr + (bi as usize), load<u8>(srcPtr + (bi as usize)));
          }
        }
      }
      vmmMapPage4k(pml4, pageVa as usize, physPage, 0x07 as i64);
      pageVa = pageEnd;
    }
  }
  return entry;
}

export function buildInitialTrapFrame(
  stackTop: usize,
  entryRip: usize,
  taskStack: usize,
  isRing3: i32
): usize {
  let rem: usize = stackTop & (15 as usize);
  let tf: usize = stackTop - rem - (160 as usize);
  for (let i: i32 = 0; i < 15; i++) {
    store<i64>(tf + ((i * 8) as usize), 0 as i64);
  }
  let csVal: i64 = isRing3 != 0 ? (0x23 as i64) : (0x08 as i64);
  let rflagsVal: i64 = isRing3 != 0 ? (0x202 as i64) : (0x002 as i64);
  let ssVal: i64 = isRing3 != 0 ? (0x1B as i64) : (0x10 as i64);
  store<i64>(tf + 120, entryRip as i64);
  store<i64>(tf + 128, csVal);
  store<i64>(tf + 136, rflagsVal);
  store<i64>(tf + 144, taskStack as i64);
  store<i64>(tf + 152, ssVal);
  return tf;
}

export function elf64BuildLinuxStack(
  stackTopPhys: usize,
  stackTopVa: usize,
  argc: i32,
  argvVa: usize,
  entryVa: usize,
  phdrVa: usize,
  phent: i32,
  phnum: i32
): usize {
  // Reserve 16 bytes for AT_RANDOM bytes at top of stack
  let randPhys: usize = stackTopPhys - (16 as usize);
  let randVa: usize = stackTopVa - (16 as usize);
  store<i64>(randPhys + 0, 0x123456789ABCDEF0 as i64);
  store<i64>(randPhys + 8, 0x0FEDCBA987654321 as i64);

  // Total qwords: argc (1) + argv (argc + 1) + envp (1) + auxv (7 * 2 = 14)
  let qwords: i32 = 1 + (argc + 1) + 1 + 14;
  if ((qwords & 1) != 0) qwords += 1; // keep RSP 16-byte aligned

  let spPhys: usize = randPhys - ((qwords * 8) as usize);
  let spVa: usize = randVa - ((qwords * 8) as usize);
  let idx: i32 = 0;

  // argc
  store<i64>(spPhys + ((idx * 8) as usize), argc as i64);
  idx += 1;

  // argv[0..argc-1], NULL
  for (let i: i32 = 0; i < argc; i++) {
    let p: i64 = argvVa != 0 ? load<i64>(argvVa + ((i * 8) as usize)) : (0 as i64);
    store<i64>(spPhys + ((idx * 8) as usize), p);
    idx += 1;
  }
  store<i64>(spPhys + ((idx * 8) as usize), 0 as i64);
  idx += 1;

  // envp[0] = NULL
  store<i64>(spPhys + ((idx * 8) as usize), 0 as i64);
  idx += 1;

  // Auxiliary Vector (AT_PHDR=3, AT_PHENT=4, AT_PHNUM=5, AT_PAGESZ=6, AT_ENTRY=9, AT_RANDOM=25, AT_NULL=0)
  store<i64>(spPhys + ((idx * 8) as usize), 3 as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), phdrVa as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), 4 as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), phent as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), 5 as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), phnum as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), 6 as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), 4096 as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), 9 as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), entryVa as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), 25 as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), randVa as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), 0 as i64); idx += 1;
  store<i64>(spPhys + ((idx * 8) as usize), 0 as i64); idx += 1;

  return spVa;
}
