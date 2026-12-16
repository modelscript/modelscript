// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 physical frame bitmap allocator (PMM) and 4-level 4KB virtual memory manager (VMM).
import { stdAlloc } from "../../alloc/arena";

let gPmmBase: usize = 0;
let gPmmPageCount: i32 = 0;
let gPmmBitmap: usize = 0;
let gPmmRefs: usize = 0;

function pteMask(): i64 {
  return ((1 as i64) << 52) - (4096 as i64);
}

export function pmmInit(basePhys: usize, pageCount: i32): void {
  let rem: usize = basePhys & (4095 as usize);
  let aligned: usize = rem == 0 ? basePhys : basePhys + ((4096 as usize) - rem);
  let count: i32 = pageCount > 0 ? pageCount : 0;
  if (count > 65536) count = 65536;
  let byteLen: i32 = (count + 7) >> 3;
  if (byteLen < 8) byteLen = 8;
  let bmp: usize = stdAlloc(byteLen);
  for (let i: i32 = 0; i < byteLen; i++) {
    store<u8>(bmp + (i as usize), 0 as u8);
  }
  gPmmBase = aligned;
  gPmmPageCount = count;
  gPmmBitmap = bmp;
  gPmmRefs = stdAlloc(count * 2);
  for (let i: i32 = 0; i < count * 2; i++) store<u8>(gPmmRefs + (i as usize), 0 as u8);
}

export function pmmAllocPage(): usize {
  if (gPmmBitmap == 0 || gPmmPageCount <= 0) return 0;
  let byteCount: i32 = (gPmmPageCount + 7) >> 3;
  for (let bi: i32 = 0; bi < byteCount; bi++) {
    let b: i32 = load<u8>(gPmmBitmap + (bi as usize)) as i32;
    if (b != 0xFF) {
      for (let bit: i32 = 0; bit < 8; bit++) {
        let idx: i32 = bi * 8 + bit;
        if (idx >= gPmmPageCount) return 0;
        if ((b & (1 << bit)) == 0) {
          store<u8>(gPmmBitmap + (bi as usize), (b | (1 << bit)) as u8);
          if (gPmmRefs != 0) {
            store<u8>(gPmmRefs + ((idx * 2) as usize), 1 as u8);
            store<u8>(gPmmRefs + ((idx * 2 + 1) as usize), 0 as u8);
          }
          let phys: usize = gPmmBase + ((idx as usize) * (4096 as usize));
          for (let wi: i32 = 0; wi < 512; wi++) {
            volatileStore<i64>(phys + ((wi * 8) as usize), 0 as i64);
          }
          ioBarrier();
          return phys;
        }
      }
    }
  }
  return 0;
}

export function pmmIncRef(physAddr: usize): void {
  if (gPmmRefs == 0 || physAddr < gPmmBase) return;
  let idx: i32 = ((physAddr - gPmmBase) / (4096 as usize)) as i32;
  if (idx < 0 || idx >= gPmmPageCount) return;
  let p: usize = gPmmRefs + ((idx * 2) as usize);
  let cur: i32 = (load<u8>(p) as i32) | ((load<u8>(p + 1) as i32) << 8);
  let nxt: i32 = cur + 1;
  store<u8>(p, (nxt & 0xFF) as u8);
  store<u8>(p + 1, ((nxt >> 8) & 0xFF) as u8);
}

export function pmmFreePage(physAddr: usize): void {
  if (gPmmBitmap == 0 || physAddr < gPmmBase) return;
  let idx: i32 = ((physAddr - gPmmBase) / (4096 as usize)) as i32;
  if (idx < 0 || idx >= gPmmPageCount) return;
  if (gPmmRefs != 0) {
    let p: usize = gPmmRefs + ((idx * 2) as usize);
    let cur: i32 = (load<u8>(p) as i32) | ((load<u8>(p + 1) as i32) << 8);
    if (cur > 1) {
      let nxt: i32 = cur - 1;
      store<u8>(p, (nxt & 0xFF) as u8);
      store<u8>(p + 1, ((nxt >> 8) & 0xFF) as u8);
      return;
    }
    store<u8>(p, 0 as u8);
    store<u8>(p + 1, 0 as u8);
  }
  let bi: i32 = idx >> 3;
  let bit: i32 = idx & 7;
  let b: i32 = load<u8>(gPmmBitmap + (bi as usize)) as i32;
  store<u8>(gPmmBitmap + (bi as usize), (b & ~(1 << bit)) as u8);
}

function walkToPt4k(pml4: usize, vaddr: usize, userBit: i64, createMissing: bool): usize {
  if (pml4 == 0) return 0;
  let mask: i64 = pteMask();
  let va: i64 = vaddr as i64;
  let i0: i32 = ((va >> 39) & 0x1FF) as i32;
  let i1: i32 = ((va >> 30) & 0x1FF) as i32;
  let i2: i32 = ((va >> 21) & 0x1FF) as i32;
  let dirFlags: i64 = (3 as i64) | userBit;

  let pml4Slot: usize = pml4 + ((i0 * 8) as usize);
  let pml4e: i64 = volatileLoad<i64>(pml4Slot);
  if ((pml4e & (1 as i64)) == (0 as i64)) {
    if (!createMissing) return 0;
    let newPdpt: usize = pmmAllocPage();
    if (newPdpt == 0) return 0;
    pml4e = (newPdpt as i64) | dirFlags;
    volatileStore<i64>(pml4Slot, pml4e);
  } else if (userBit != (0 as i64) && (pml4e & (4 as i64)) == (0 as i64)) {
    pml4e = pml4e | (4 as i64);
    volatileStore<i64>(pml4Slot, pml4e);
  }
  let pdpt: usize = (pml4e & mask) as usize;

  let pdptSlot: usize = pdpt + ((i1 * 8) as usize);
  let pdpte: i64 = volatileLoad<i64>(pdptSlot);
  if ((pdpte & (1 as i64)) == (0 as i64)) {
    if (!createMissing) return 0;
    let newPd: usize = pmmAllocPage();
    if (newPd == 0) return 0;
    pdpte = (newPd as i64) | dirFlags;
    volatileStore<i64>(pdptSlot, pdpte);
  } else if (userBit != (0 as i64) && (pdpte & (4 as i64)) == (0 as i64)) {
    pdpte = pdpte | (4 as i64);
    volatileStore<i64>(pdptSlot, pdpte);
  }
  let pd: usize = (pdpte & mask) as usize;

  let pdSlot: usize = pd + ((i2 * 8) as usize);
  let pde: i64 = volatileLoad<i64>(pdSlot);
  if ((pde & (1 as i64)) == (0 as i64)) {
    if (!createMissing) return 0;
    let newPt: usize = pmmAllocPage();
    if (newPt == 0) return 0;
    pde = (newPt as i64) | dirFlags;
    volatileStore<i64>(pdSlot, pde);
  } else if ((pde & (0x80 as i64)) != (0 as i64)) {
    // Split 2MB large page into 512 identity-mapped 4KB pages
    let newPt: usize = pmmAllocPage();
    if (newPt == 0) return 0;
    let base2m: i64 = pde & mask;
    let leafFlags: i64 = pde & (7 as i64);
    for (let pi: i32 = 0; pi < 512; pi++) {
      volatileStore<i64>(
        newPt + ((pi * 8) as usize),
        (base2m + ((pi as i64) * (4096 as i64))) | leafFlags
      );
    }
    ioBarrier();
    pde = (newPt as i64) | (3 as i64) | (pde & (4 as i64)) | userBit;
    volatileStore<i64>(pdSlot, pde);
  } else if (userBit != (0 as i64) && (pde & (4 as i64)) == (0 as i64)) {
    pde = pde | (4 as i64);
    volatileStore<i64>(pdSlot, pde);
  }
  return (pde & mask) as usize;
}

export function vmmMapPage4k(pml4: usize, vaddr: usize, paddr: usize, flags: i64): void {
  let userBit: i64 = flags & (4 as i64);
  let pt: usize = walkToPt4k(pml4, vaddr, userBit, true);
  if (pt == 0) return;
  let mask: i64 = pteMask();
  let i3: i32 = (((vaddr as i64) >> 12) & 0x1FF) as i32;
  volatileStore<i64>(pt + ((i3 * 8) as usize), ((paddr as i64) & mask) | flags | (1 as i64));
  ioBarrier();
  invlpg(vaddr);
}

export function vmmUnmapPage4k(pml4: usize, vaddr: usize): void {
  let pt: usize = walkToPt4k(pml4, vaddr, 0 as i64, false);
  if (pt == 0) return;
  let i3: i32 = (((vaddr as i64) >> 12) & 0x1FF) as i32;
  volatileStore<i64>(pt + ((i3 * 8) as usize), 0 as i64);
  ioBarrier();
  invlpg(vaddr);
}

export function vmmCloneKernelPml4(kernelPml4: usize): usize {
  let newPml4: usize = pmmAllocPage();
  if (newPml4 == 0 || kernelPml4 == 0) return newPml4;
  let mask: i64 = pteMask();
  for (let i0: i32 = 0; i0 < 512; i0++) {
    let e0: i64 = volatileLoad<i64>(kernelPml4 + ((i0 * 8) as usize));
    if ((e0 & (1 as i64)) == (0 as i64)) continue;
    let oldPdpt: usize = (e0 & mask) as usize;
    let newPdpt: usize = pmmAllocPage();
    if (newPdpt == 0) return 0;
    for (let i1: i32 = 0; i1 < 512; i1++) {
      let e1: i64 = volatileLoad<i64>(oldPdpt + ((i1 * 8) as usize));
      if ((e1 & (1 as i64)) == (0 as i64)) continue;
      if ((e1 & (0x80 as i64)) != (0 as i64)) {
        volatileStore<i64>(newPdpt + ((i1 * 8) as usize), e1);
        continue;
      }
      let oldPd: usize = (e1 & mask) as usize;
      let newPd: usize = pmmAllocPage();
      if (newPd == 0) return 0;
      for (let i2: i32 = 0; i2 < 512; i2++) {
        let e2: i64 = volatileLoad<i64>(oldPd + ((i2 * 8) as usize));
        if ((e2 & (1 as i64)) == (0 as i64)) continue;
        if ((e2 & (0x80 as i64)) != (0 as i64)) {
          volatileStore<i64>(newPd + ((i2 * 8) as usize), e2);
          continue;
        }
        let oldPt: usize = (e2 & mask) as usize;
        let newPt: usize = pmmAllocPage();
        if (newPt == 0) return 0;
        for (let i3: i32 = 0; i3 < 512; i3++) {
          volatileStore<i64>(newPt + ((i3 * 8) as usize), volatileLoad<i64>(oldPt + ((i3 * 8) as usize)));
        }
        volatileStore<i64>(newPd + ((i2 * 8) as usize), (newPt as i64) | (e2 & ~mask));
      }
      volatileStore<i64>(newPdpt + ((i1 * 8) as usize), (newPd as i64) | (e1 & ~mask));
    }
    volatileStore<i64>(newPml4 + ((i0 * 8) as usize), (newPdpt as i64) | (e0 & ~mask));
  }
  ioBarrier();
  return newPml4;
}

export function pmmAllocContiguous(numPages: i32): usize {
  if (gPmmBitmap == 0 || gPmmPageCount <= 0 || numPages <= 0) return 0;
  let run: i32 = 0;
  let startIdx: i32 = 0;
  for (let idx: i32 = 0; idx < gPmmPageCount; idx++) {
    let bi: i32 = idx >> 3;
    let bit: i32 = idx & 7;
    let b: i32 = load<u8>(gPmmBitmap + (bi as usize)) as i32;
    if ((b & (1 << bit)) == 0) {
      if (run == 0) startIdx = idx;
      run += 1;
      if (run == numPages) {
        for (let k: i32 = 0; k < numPages; k++) {
          let pIdx: i32 = startIdx + k;
          let pBi: i32 = pIdx >> 3;
          let pBit: i32 = pIdx & 7;
          let curB: i32 = load<u8>(gPmmBitmap + (pBi as usize)) as i32;
          store<u8>(gPmmBitmap + (pBi as usize), (curB | (1 << pBit)) as u8);
        }
        let phys: usize = gPmmBase + ((startIdx as usize) * (4096 as usize));
        let totalQwords: i32 = numPages * 512;
        for (let wi: i32 = 0; wi < totalQwords; wi++) {
          volatileStore<i64>(phys + ((wi * 8) as usize), 0 as i64);
        }
        ioBarrier();
        return phys;
      }
    } else {
      run = 0;
    }
  }
  return 0;
}

export function vmmMapMmioRange(pml4: usize, physAddr: usize, byteSize: usize): void {
  if (pml4 == 0 || physAddr == 0 || byteSize == 0) return;
  let start: usize = physAddr & ((~(4095 as i64)) as usize);
  let end: usize = (physAddr + byteSize + (4095 as usize)) & ((~(4095 as i64)) as usize);
  let cur: usize = start;
  while (cur < end) {
    vmmMapPage4k(pml4, cur, cur, 0x1B as i64); // Present | Writable | PWT | PCD
    cur += 4096 as usize;
  }
}

export function vmmCloneUserSpace(srcPml4: usize, kernelPml4: usize): usize {
  let dstPml4: usize = vmmCloneKernelPml4(kernelPml4);
  if (dstPml4 == 0 || srcPml4 == 0) return dstPml4;
  let mask: i64 = pteMask();
  for (let i0: i32 = 0; i0 < 256; i0++) {
    let e0: i64 = volatileLoad<i64>(srcPml4 + ((i0 * 8) as usize));
    if ((e0 & (0x05 as i64)) != (0x05 as i64)) continue; // Present & User
    let pdpt: usize = (e0 & mask) as usize;
    for (let i1: i32 = 0; i1 < 512; i1++) {
      let e1: i64 = volatileLoad<i64>(pdpt + ((i1 * 8) as usize));
      if ((e1 & (0x05 as i64)) != (0x05 as i64) || (e1 & (0x80 as i64)) != (0 as i64)) continue;
      let pd: usize = (e1 & mask) as usize;
      for (let i2: i32 = 0; i2 < 512; i2++) {
        let e2: i64 = volatileLoad<i64>(pd + ((i2 * 8) as usize));
        if ((e2 & (0x05 as i64)) != (0x05 as i64) || (e2 & (0x80 as i64)) != (0 as i64)) continue;
        let pt: usize = (e2 & mask) as usize;
        for (let i3: i32 = 0; i3 < 512; i3++) {
          let e3: i64 = volatileLoad<i64>(pt + ((i3 * 8) as usize));
          if ((e3 & (0x05 as i64)) != (0x05 as i64)) continue;
          let srcPhys: usize = (e3 & mask) as usize;
          let dstPhys: usize = pmmAllocPage();
          if (dstPhys == 0) return 0;
          for (let wi: i32 = 0; wi < 512; wi++) {
            volatileStore<i64>(dstPhys + ((wi * 8) as usize), volatileLoad<i64>(srcPhys + ((wi * 8) as usize)));
          }
          let va: usize =
            ((((i0 as i64) << 39) |
              ((i1 as i64) << 30) |
              ((i2 as i64) << 21) |
              ((i3 as i64) << 12)) as usize);
          vmmMapPage4k(dstPml4, va, dstPhys, e3 & (0xFFF as i64));
        }
      }
    }
  }
  ioBarrier();
  return dstPml4;
}

export function vmmFreeUserSpace(pml4: usize): void {
  if (pml4 == 0) return;
  let mask: i64 = pteMask();
  for (let i0: i32 = 0; i0 < 256; i0++) {
    let e0: i64 = volatileLoad<i64>(pml4 + ((i0 * 8) as usize));
    if ((e0 & (0x05 as i64)) != (0x05 as i64)) continue;
    let pdpt: usize = (e0 & mask) as usize;
    for (let i1: i32 = 0; i1 < 512; i1++) {
      let e1: i64 = volatileLoad<i64>(pdpt + ((i1 * 8) as usize));
      if ((e1 & (0x05 as i64)) != (0x05 as i64) || (e1 & (0x80 as i64)) != (0 as i64)) continue;
      let pd: usize = (e1 & mask) as usize;
      for (let i2: i32 = 0; i2 < 512; i2++) {
        let e2: i64 = volatileLoad<i64>(pd + ((i2 * 8) as usize));
        if ((e2 & (0x05 as i64)) != (0x05 as i64) || (e2 & (0x80 as i64)) != (0 as i64)) continue;
        let pt: usize = (e2 & mask) as usize;
        for (let i3: i32 = 0; i3 < 512; i3++) {
          let e3: i64 = volatileLoad<i64>(pt + ((i3 * 8) as usize));
          if ((e3 & (0x05 as i64)) == (0x05 as i64)) {
            pmmFreePage((e3 & mask) as usize);
            volatileStore<i64>(pt + ((i3 * 8) as usize), 0 as i64);
          }
        }
      }
    }
  }
  ioBarrier();
}

export function vmmCloneUserSpaceCow(srcPml4: usize, kernelPml4: usize): usize {
  let dstPml4: usize = vmmCloneKernelPml4(kernelPml4);
  if (dstPml4 == 0 || srcPml4 == 0) return dstPml4;
  let mask: i64 = pteMask();
  for (let i0: i32 = 0; i0 < 256; i0++) {
    let e0: i64 = volatileLoad<i64>(srcPml4 + ((i0 * 8) as usize));
    if ((e0 & (0x05 as i64)) != (0x05 as i64)) continue;
    let pdpt: usize = (e0 & mask) as usize;
    for (let i1: i32 = 0; i1 < 512; i1++) {
      let e1: i64 = volatileLoad<i64>(pdpt + ((i1 * 8) as usize));
      if ((e1 & (0x05 as i64)) != (0x05 as i64) || (e1 & (0x80 as i64)) != (0 as i64)) continue;
      let pd: usize = (e1 & mask) as usize;
      for (let i2: i32 = 0; i2 < 512; i2++) {
        let e2: i64 = volatileLoad<i64>(pd + ((i2 * 8) as usize));
        if ((e2 & (0x05 as i64)) != (0x05 as i64) || (e2 & (0x80 as i64)) != (0 as i64)) continue;
        let pt: usize = (e2 & mask) as usize;
        for (let i3: i32 = 0; i3 < 512; i3++) {
          let slot: usize = pt + ((i3 * 8) as usize);
          let e3: i64 = volatileLoad<i64>(slot);
          if ((e3 & (0x05 as i64)) != (0x05 as i64)) continue;
          let phys: usize = (e3 & mask) as usize;
          let cowFlags: i64 = ((e3 & (0xFFF as i64)) & ~(2 as i64)) | (0x200 as i64);
          volatileStore<i64>(slot, (phys as i64) | cowFlags);
          pmmIncRef(phys);
          let va: usize =
            ((((i0 as i64) << 39) |
              ((i1 as i64) << 30) |
              ((i2 as i64) << 21) |
              ((i3 as i64) << 12)) as usize);
          vmmMapPage4k(dstPml4, va, phys, cowFlags);
          invlpg(va);
        }
      }
    }
  }
  ioBarrier();
  return dstPml4;
}

export function vmmHandleCowFault(pml4: usize, faultVa: usize): i32 {
  let pt: usize = walkToPt4k(pml4, faultVa, 0 as i64, false);
  if (pt == 0) return 0;
  let i3: i32 = (((faultVa as i64) >> 12) & 0x1FF) as i32;
  let slot: usize = pt + ((i3 * 8) as usize);
  let pte: i64 = volatileLoad<i64>(slot);
  if ((pte & (0x205 as i64)) != (0x205 as i64)) return 0; // Not Present+User+COW
  let mask: i64 = pteMask();
  let oldPhys: usize = (pte & mask) as usize;
  let newPhys: usize = pmmAllocPage();
  if (newPhys == 0) return 0;
  for (let wi: i32 = 0; wi < 512; wi++) {
    volatileStore<i64>(newPhys + ((wi * 8) as usize), volatileLoad<i64>(oldPhys + ((wi * 8) as usize)));
  }
  let newFlags: i64 = ((pte & (0xFFF as i64)) & ~(0x200 as i64)) | (0x02 as i64);
  volatileStore<i64>(slot, (newPhys as i64) | newFlags);
  pmmFreePage(oldPhys);
  ioBarrier();
  invlpg(faultVa & ((~(4095 as i64)) as usize));
  return 1;
}
