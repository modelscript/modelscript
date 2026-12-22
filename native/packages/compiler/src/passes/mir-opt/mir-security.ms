// SPDX-License-Identifier: AGPL-3.0-or-later
// Forward Constant-Time & Taint Security Lattice Analysis on Canonical SoA MIR.
// Tracks bitmask lattice:
//   SEC_PUBLIC    = 0
//   SEC_SECRET    = 1
//   SEC_UNTRUSTED = 2
//   Join          = bitwise OR (Secret | Untrusted = 3)
// Propagates across SSA instructions, stack.store/stack.load slots, and CFG block
// arguments. Respects explicit `BUILTIN_CT_DECLASSIFY_I32` declassification.
// Enforces constant-time non-interference: Secret values may NEVER reach branch
// or switch conditions, memory addresses/indices, or variable-time div/rem ops.
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { BUILTIN_CT_DECLASSIFY_I32 } from "../../ir/types";
import { MirFunc, MirModule } from "../../ir/mir";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  MIR_OP_BUILTIN,
  MIR_OP_FIELD_ADDR,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  mirOpIsIntDivRem,
  SEC_SECRET,
  TERM_BR,
  TERM_SWITCH,
} from "../../ir/mir-types";

function writeSecErr(errOut: ByteBuffer?, msg: u8*, blkId: i32, instId: i32): void {
  if (errOut == null) return;
  let eo = errOut;
  eo.writeString("[mir-verify:security] bb" as u8*);
  eo.writeDecimalI32(blkId);
  if (instId >= 0) {
    eo.writeString(" inst#" as u8*);
    eo.writeDecimalI32(instId);
  }
  eo.writeString(": " as u8*);
  eo.writeString(msg);
  eo.writeByte(10);
}

export function mirAnalyzeSecurity(mod: MirModule, fn: MirFunc, errOut: ByteBuffer?): i32 {
  if (fn.blkCount <= 0 || fn.valCount <= 0) return 0;
  if (mod.fnCount < 0) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);

  let vc = fn.valCount;
  let n = fn.blkCount;
  unsafe { let sec = alloc(((vc + 1) as usize)) as u8*;
  for (let v = 0; v < vc; v += 1) {
    sec[v] = fn.getValSecLabel(v);
  }

  let changed = true;
  let iters = 0;
  let maxIters = n * 8 + 16;
  while (changed && iters < maxIters) {
    changed = false;
    iters += 1;
    for (let ri = 0; ri < fn.rpoCount; ri += 1) {
      let bid = fn.rpo[ri];
      let ii = fn.blkFirstInst[bid];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let ac = fn.instArgCount[ii] as i32;
        let as0 = fn.instArgStart[ii];
        let dst = fn.instDstVal[ii];

        if (op == MIR_OP_STACK_STORE && ac >= 2) {
          let slotV = fn.argPool[as0];
          let valV = fn.argPool[as0 + 1];
          if (slotV >= 0 && slotV < vc && valV >= 0 && valV < vc) {
            let nextS = ((sec[slotV] as i32) | (sec[valV] as i32)) as u8;
            if (nextS != sec[slotV]) {
              sec[slotV] = nextS;
              changed = true;
            }
          }
        } else if (dst >= 0 && dst < vc) {
          let joined = sec[dst] as i32;
          if (op == MIR_OP_BUILTIN && fn.instExtra[ii] == BUILTIN_CT_DECLASSIFY_I32) {
            // Explicit audited declassification clears SEC_SECRET bit (keeps SEC_UNTRUSTED).
            let srcMask = 0;
            if (ac >= 1) {
              let av = fn.argPool[as0];
              if (av >= 0 && av < vc) srcMask = sec[av] as i32;
            }
            joined = srcMask & (~SEC_SECRET);
            if ((joined as u8) != sec[dst]) {
              sec[dst] = joined as u8;
              changed = true;
            }
          } else {
            for (let ai = 0; ai < ac; ai += 1) {
              let av = fn.argPool[as0 + ai];
              if (av >= 0 && av < vc) {
                joined = joined | (sec[av] as i32);
              }
            }
            if ((joined as u8) != sec[dst]) {
              sec[dst] = joined as u8;
              changed = true;
            }
          }
        }
        ii = fn.instNext[ii];
      }

      // Propagate taint across CFG edge arguments -> successor block parameters.
      let s0 = fn.blkSucc0[bid];
      if (s0 >= 0 && s0 < n && fn.blkArg0Count[bid] > 0) {
        let ac0 = fn.blkArg0Count[bid];
        let pc0 = fn.blkParamCount[s0];
        let cnt = ac0 if ac0 < pc0 else pc0;
        let as0 = fn.blkArg0Start[bid];
        let ps0 = fn.blkParamStart[s0];
        for (let k = 0; k < cnt; k += 1) {
          let av = fn.argPool[as0 + k];
          let pv = fn.argPool[ps0 + k];
          if (av >= 0 && av < vc && pv >= 0 && pv < vc) {
            let nextS = ((sec[pv] as i32) | (sec[av] as i32)) as u8;
            if (nextS != sec[pv]) {
              sec[pv] = nextS;
              changed = true;
            }
          }
        }
      }
      if (fn.blkTermOp[bid] == TERM_BR) {
        let s1 = fn.blkSucc1[bid];
        if (s1 >= 0 && s1 < n && fn.blkArg1Count[bid] > 0) {
          let ac1 = fn.blkArg1Count[bid];
          let pc1 = fn.blkParamCount[s1];
          let cnt = ac1 if ac1 < pc1 else pc1;
          let as1 = fn.blkArg1Start[bid];
          let ps1 = fn.blkParamStart[s1];
          for (let k = 0; k < cnt; k += 1) {
            let av = fn.argPool[as1 + k];
            let pv = fn.argPool[ps1 + k];
            if (av >= 0 && av < vc && pv >= 0 && pv < vc) {
              let nextS = ((sec[pv] as i32) | (sec[av] as i32)) as u8;
              if (nextS != sec[pv]) {
                sec[pv] = nextS;
                changed = true;
              }
            }
          }
        }
      }
    }
  }

  for (let v = 0; v < vc; v += 1) {
    fn.setValSecLabel(v, sec[v]);
  }

  // Enforce constant-time non-interference: SEC_SECRET must never leak into timing channels.
  let errs = 0;
  for (let ri = 0; ri < fn.rpoCount; ri += 1) {
    let bid = fn.rpo[ri];
    let ii = fn.blkFirstInst[bid];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      if (mirOpIsIntDivRem(op)) {
        for (let ai = 0; ai < ac; ai += 1) {
          let av = fn.argPool[as0 + ai];
          if (av >= 0 && av < vc && ((sec[av] as i32) & SEC_SECRET) != 0) {
            writeSecErr(errOut, "secret value used in variable-time div/rem" as u8*, bid, ii);
            errs += 1;
          }
        }
      } else if (
        op == MIR_OP_LOAD || op == MIR_OP_STORE || op == MIR_OP_FIELD_ADDR ||
        op == MIR_OP_INDEX_ADDR || op == MIR_OP_ND_LOAD || op == MIR_OP_ND_STORE
      ) {
        if (ac >= 1) {
          let addr = fn.argPool[as0];
          if (addr >= 0 && addr < vc && ((sec[addr] as i32) & SEC_SECRET) != 0) {
            writeSecErr(errOut, "secret value used as memory address" as u8*, bid, ii);
            errs += 1;
          }
        }
        if (op == MIR_OP_INDEX_ADDR && ac >= 2) {
          let idxV = fn.argPool[as0 + 1];
          if (idxV >= 0 && idxV < vc && ((sec[idxV] as i32) & SEC_SECRET) != 0) {
            writeSecErr(errOut, "secret value used as memory index" as u8*, bid, ii);
            errs += 1;
          }
        }
        if (op == MIR_OP_ND_LOAD && ac >= 2) {
          for (let ai = 1; ai < ac; ai += 1) {
            let iv = fn.argPool[as0 + ai];
            if (iv >= 0 && iv < vc && ((sec[iv] as i32) & SEC_SECRET) != 0) {
              writeSecErr(errOut, "secret value used as ndview index" as u8*, bid, ii);
              errs += 1;
            }
          }
        }
        if (op == MIR_OP_ND_STORE && ac >= 3) {
          for (let ai = 1; ai < ac - 1; ai += 1) {
            let iv = fn.argPool[as0 + ai];
            if (iv >= 0 && iv < vc && ((sec[iv] as i32) & SEC_SECRET) != 0) {
              writeSecErr(errOut, "secret value used as ndview index" as u8*, bid, ii);
              errs += 1;
            }
          }
        }
      }
      ii = fn.instNext[ii];
    }

    let term = fn.blkTermOp[bid];
    if (term == TERM_BR || term == TERM_SWITCH) {
      let cv = fn.blkCondVal[bid];
      if (cv >= 0 && cv < vc && ((sec[cv] as i32) & SEC_SECRET) != 0) {
        writeSecErr(errOut, "secret value used in branch/switch condition" as u8*, bid, -1);
        errs += 1;
      }
    }
  }
  return errs; }
}
