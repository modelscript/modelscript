// SPDX-License-Identifier: AGPL-3.0-or-later
// MIR Scalar Replacement of Aggregates (SROA):
// Splits non-escaping STACK_SLOT aggregates accessed exclusively through
// constant-offset FIELD_ADDR + non-volatile LOAD/STORE into per-field scalar
// STACK_SLOTs (up to 16 distinct fields per aggregate), unlocking Mem2Reg!
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { MirBuilder } from "../../ir/mir-builder";
import {
  AS_STACK,
  instIsVolatile,
  MIR_OP_FIELD_ADDR,
  MIR_OP_LOAD,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  TY_MIR_VOID,
} from "../../ir/mir-types";
import { mirUnlinkInst } from "./mir-opt-util";

const MAX_SROA_FIELDS: i32 = 16;

let gSroaBld: MirBuilder? = null;

function acquireSroaBuilder(mod: MirModule, fn: MirFunc): MirBuilder {
  let existing = gSroaBld;
  if (existing != null) {
    existing.resetForMod(mod, fn);
    return existing;
  }
  let created = new MirBuilder(mod, fn);
  gSroaBld = created;
  return created;
}

function markEscaped(escaped: u8*, v: i32, vc: i32): void {
  unsafe { if (v >= 0 && v < vc) escaped[v] = 1u8; }
}

export function mirRunSroa(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 0 || fn.valCount <= 0) return 0;
  let scMark = scratchMark();
  let vc = fn.valCount;
  unsafe { let isSlot = scratchAlloc(vc as usize) as u8*;
  let slotBad = scratchAlloc(vc as usize) as u8*;
  let isFieldAddrOf = scratchAlloc((vc as usize) * 4) as i32*;
  let faOff = scratchAlloc((vc as usize) * 4) as i32*;
  let faInst = scratchAlloc((vc as usize) * 4) as i32*;
  let slotFirstFa = scratchAlloc((vc as usize) * 4) as i32*;
  let slotLastFa = scratchAlloc((vc as usize) * 4) as i32*;
  let faNext = scratchAlloc((vc as usize) * 4) as i32*;
  for (let v = 0; v < vc; v += 1) {
    isSlot[v] = 0u8;
    slotBad[v] = 0u8;
    isFieldAddrOf[v] = -1;
    faOff[v] = 0;
    faInst[v] = -1;
    slotFirstFa[v] = -1;
    slotLastFa[v] = -1;
    faNext[v] = -1;
  }

  // 1. Identify all STACK_SLOT values.
  let slotCount = 0;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      if ((fn.instOp[ii] as i32) == MIR_OP_STACK_SLOT) {
        let dst = fn.instDstVal[ii];
        if (dst >= 0 && dst < vc) {
          isSlot[dst] = 1u8;
          slotCount += 1;
        }
      }
      ii = fn.instNext[ii];
    }
  }
  if (slotCount == 0) {
    scratchReset(scMark);
    return 0;
  }

  // 2. Find FIELD_ADDRs directly derived from a STACK_SLOT; mark any other use of a slot as bad.
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      if (op == MIR_OP_FIELD_ADDR && ac == 1) {
        let base = fn.argPool[as0];
        let off = fn.instExtra[ii];
        let dst = fn.instDstVal[ii];
        if (base >= 0 && base < vc && isSlot[base] != 0u8) {
          if (off >= 0 && dst >= 0 && dst < vc) {
            isFieldAddrOf[dst] = base;
            faOff[dst] = off;
            faInst[dst] = ii;
            let prevFa = slotLastFa[base];
            if (prevFa < 0) slotFirstFa[base] = dst;
            else faNext[prevFa] = dst;
            slotLastFa[base] = dst;
          } else {
            slotBad[base] = 1u8;
          }
        }
      } else {
        for (let ai = 0; ai < ac; ai += 1) {
          let av = fn.argPool[as0 + ai];
          if (av >= 0 && av < vc && isSlot[av] != 0u8) slotBad[av] = 1u8;
        }
      }
      ii = fn.instNext[ii];
    }
    let cv = fn.blkCondVal[bi];
    if (cv >= 0 && cv < vc && isSlot[cv] != 0u8) slotBad[cv] = 1u8;
    let rv = fn.blkRetVal[bi];
    if (rv >= 0 && rv < vc && isSlot[rv] != 0u8) slotBad[rv] = 1u8;
    for (let i = 0; i < fn.blkArg0Count[bi]; i += 1) {
      let v = fn.argPool[fn.blkArg0Start[bi] + i];
      if (v >= 0 && v < vc && isSlot[v] != 0u8) slotBad[v] = 1u8;
    }
    for (let i = 0; i < fn.blkArg1Count[bi]; i += 1) {
      let v = fn.argPool[fn.blkArg1Start[bi] + i];
      if (v >= 0 && v < vc && isSlot[v] != 0u8) slotBad[v] = 1u8;
    }
  }

  // 3. Verify every use of each candidate FIELD_ADDR is strictly non-volatile LOAD or STORE addr.
  let slotFirstMem = scratchAlloc((vc as usize) * 4) as i32*;
  let slotLastMem = scratchAlloc((vc as usize) * 4) as i32*;
  let ic = fn.instCount;
  let memNext = scratchAlloc(((ic + 1) as usize) * 4) as i32*;
  for (let v = 0; v < vc; v += 1) {
    slotFirstMem[v] = -1;
    slotLastMem[v] = -1;
  }
  for (let i = 0; i <= ic; i += 1) memNext[i] = -1;

  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let flags = fn.instFlags[ii] as i32;
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      if (op == MIR_OP_LOAD && ac == 1 && !instIsVolatile(flags)) {
        let addr = fn.argPool[as0];
        if (addr >= 0 && addr < vc && isFieldAddrOf[addr] >= 0) {
          let s = isFieldAddrOf[addr];
          let pm = slotLastMem[s];
          if (pm < 0) slotFirstMem[s] = ii;
          else memNext[pm] = ii;
          slotLastMem[s] = ii;
        }
      } else if (op == MIR_OP_STORE && ac == 2 && !instIsVolatile(flags)) {
        let addr = fn.argPool[as0];
        let val = fn.argPool[as0 + 1];
        if (addr >= 0 && addr < vc && isFieldAddrOf[addr] >= 0) {
          let s = isFieldAddrOf[addr];
          let pm = slotLastMem[s];
          if (pm < 0) slotFirstMem[s] = ii;
          else memNext[pm] = ii;
          slotLastMem[s] = ii;
        }
        if (val >= 0 && val < vc && isFieldAddrOf[val] >= 0) markEscaped(slotBad, isFieldAddrOf[val], vc);
      } else {
        for (let ai = 0; ai < ac; ai += 1) {
          let av = fn.argPool[as0 + ai];
          if (av >= 0 && av < vc && isFieldAddrOf[av] >= 0) markEscaped(slotBad, isFieldAddrOf[av], vc);
        }
      }
      ii = fn.instNext[ii];
    }
    let cv = fn.blkCondVal[bi];
    if (cv >= 0 && cv < vc && isFieldAddrOf[cv] >= 0) markEscaped(slotBad, isFieldAddrOf[cv], vc);
    let rv = fn.blkRetVal[bi];
    if (rv >= 0 && rv < vc && isFieldAddrOf[rv] >= 0) markEscaped(slotBad, isFieldAddrOf[rv], vc);
    for (let i = 0; i < fn.blkArg0Count[bi]; i += 1) {
      let v = fn.argPool[fn.blkArg0Start[bi] + i];
      if (v >= 0 && v < vc && isFieldAddrOf[v] >= 0) markEscaped(slotBad, isFieldAddrOf[v], vc);
    }
    for (let i = 0; i < fn.blkArg1Count[bi]; i += 1) {
      let v = fn.argPool[fn.blkArg1Start[bi] + i];
      if (v >= 0 && v < vc && isFieldAddrOf[v] >= 0) markEscaped(slotBad, isFieldAddrOf[v], vc);
    }
  }

  // 4. For each surviving slot, collect (offset -> scalar MirType), check consistency & <= MAX_SROA_FIELDS.
  let splitCount = 0;
  let offs = scratchAlloc((MAX_SROA_FIELDS as usize) * 4) as i32*;
  let tys = scratchAlloc((MAX_SROA_FIELDS as usize) * 4) as i32*;
  let newSlots = scratchAlloc((MAX_SROA_FIELDS as usize) * 4) as i32*;

  for (let s = 0; s < vc; s += 1) {
    if (isSlot[s] == 0u8 || slotBad[s] != 0u8) continue;
    let fCnt = 0;
    let ok = true;
    let mii = slotFirstMem[s];
    while (mii >= 0) {
      let op = fn.instOp[mii] as i32;
      let addr = fn.argPool[fn.instArgStart[mii]];
      let off = faOff[addr];
      let fTy = fn.instTy[mii] if op == MIR_OP_LOAD else fn.valTy[fn.argPool[fn.instArgStart[mii] + 1]];
      if (fTy == TY_MIR_VOID) {
        ok = false;
        break;
      }
      let found = -1;
      for (let k = 0; k < fCnt; k += 1) {
        if (offs[k] == off) {
          found = k;
          break;
        }
      }
      if (found < 0) {
        if (fCnt >= MAX_SROA_FIELDS) {
          ok = false;
          break;
        }
        offs[fCnt] = off;
        tys[fCnt] = fTy;
        fCnt += 1;
      } else if (!mod.typeEquals(tys[found], fTy)) {
        ok = false;
        break;
      }
      mii = memNext[mii];
    }
    if (!ok || fCnt == 0) continue;

    // Emit scalar STACK_SLOTs at the HEAD of bb0 so they dominate every use in bb0 and beyond.
    let slotDefInst = fn.valDefInst[s];
    let locId = fn.getInstLocId(slotDefInst) if slotDefInst >= 0 else 0;
    let firstInBb0 = fn.blkFirstInst[0];
    fn.ensureInstCapExact(fn.instCount + fCnt);
    fn.ensureValCapExact(fn.valCount + fCnt);
    let bld = acquireSroaBuilder(mod, fn);
    bld.positionAtBlock(0);
    for (let k = 0; k < fCnt; k += 1) {
      let ptrTy = mod.internPtrType(tys[k], AS_STACK);
      let ns = bld.appendInst0(MIR_OP_STACK_SLOT, ptrTy, 0, 0, 0 as i64, locId);
      let nsInst = fn.valDefInst[ns];
      // Move nsInst from tail of bb0 to immediately before firstInBb0 if bb0 already had instructions.
      if (firstInBb0 >= 0 && nsInst != firstInBb0) {
        let prevTail = fn.instPrev[nsInst];
        if (prevTail >= 0) fn.instNext[prevTail] = -1;
        fn.blkLastInst[0] = prevTail;
        let oldFirstPrev = fn.instPrev[firstInBb0];
        fn.instPrev[nsInst] = oldFirstPrev;
        fn.instNext[nsInst] = firstInBb0;
        if (oldFirstPrev >= 0) fn.instNext[oldFirstPrev] = nsInst;
        else fn.blkFirstInst[0] = nsInst;
        fn.instPrev[firstInBb0] = nsInst;
      }
      newSlots[k] = ns;
    }

    // Rewrite every LOAD(fieldAddr) -> STACK_LOAD(newSlot) and STORE(fieldAddr, v) -> STACK_STORE(newSlot, v).
    let rii = slotFirstMem[s];
    while (rii >= 0) {
      let op = fn.instOp[rii] as i32;
      let addr = fn.argPool[fn.instArgStart[rii]];
      let off = faOff[addr];
      let found = 0;
      for (let k = 0; k < fCnt; k += 1) {
        if (offs[k] == off) {
          found = k;
          break;
        }
      }
      fn.argPool[fn.instArgStart[rii]] = newSlots[found];
      fn.instOp[rii] = (MIR_OP_STACK_LOAD if op == MIR_OP_LOAD else MIR_OP_STACK_STORE) as u16;
      rii = memNext[rii];
    }

    // Unlink dead FIELD_ADDRs for slot s and the original aggregate STACK_SLOT.
    let fv = slotFirstFa[s];
    while (fv >= 0) {
      if (faInst[fv] >= 0) {
        mirUnlinkInst(fn, faInst[fv]);
      }
      fv = faNext[fv];
    }
    if (slotDefInst >= 0) mirUnlinkInst(fn, slotDefInst);
    splitCount += 1;
  }

  scratchReset(scMark);
  return splitCount; }
}
