// SPDX-License-Identifier: AGPL-3.0-or-later
// Built-in 7-invariant structural verifier for Canonical SoA MIR:
//   1. SSA Dominance & Types
//   2. Region Discipline (nesting, acyclicity, edge param counts/types, entry rule)
//   3. Linear Resource Balance (consume-once across all exit paths, no leaks/double-use)
//   4. Effect Containment (inst effects ⊆ region effectMask ⊆ fn effectMask)
//   5. GPU Uniformity (barrier => wg uniform; subgroup.* => wg or sg uniform)
//   6. Constant-Time Security (Secret never enters branch/switch/addr/index/div/rem)
//   7. Proof Integrity (every proved_guard / vmCertId references valid uninvalidated cert)
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { diagError } from "../diag";
import { MirFunc, MirModule } from "./mir";
import { mirAnalyzeFunc, mirDominates } from "./mir-cfg";
import { mirAnalyzeSecurity } from "../passes/mir-opt/mir-security";
import { mirAnalyzeUniformity } from "../passes/mir-opt/mir-uniformity";
import {
  CC_KERNEL,
  EFF_ALLOC,
  EFF_ATOMIC,
  EFF_BARRIER,
  EFF_MEM_READ,
  EFF_MEM_WRITE,
  EFF_NONE,
  EFF_TRAP,
  FN_FLAG_VARIADIC,
  LINK_IMPORT,
  instOvfMode,
  MIR_OP_ADD,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BARRIER,
  MIR_OP_BITNOT,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_COPY,
  MIR_OP_FCMP,
  MIR_OP_FENCE,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMA,
  MIR_OP_FN_ADDR,
  MIR_OP_FNEG,
  MIR_OP_GC_GET,
  MIR_OP_GC_NEW,
  MIR_OP_GC_SET,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LINEAR_CONSUME,
  MIR_OP_LNOT,
  MIR_OP_LOAD,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_MUL,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_NEG,
  MIR_OP_PROVED_GUARD,
  MIR_OP_SDIV,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_SREM,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_STR_ADDR,
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_VEC_OP,
  MIR_TY_GCREF,
  MIR_TY_LINEAR,
  MIR_TY_PTR,
  MIR_TY_VEC,
  mirOpIsFloatBinary,
  mirOpIsIntBinary,
  mirOpIsIntDivRem,
  OVF_TRAP,
  SEC_SECRET,
  TERM_BR,
  TERM_JMP,
  TERM_NONE,
  TERM_RET,
  TERM_SWITCH,
  TERM_YIELD,
  TY_MIR_BOOL,
  TY_MIR_VOID,
  UNIF_SUBGROUP,
  UNIF_WORKGROUP,
  VEC_EXTRACT,
  VEC_LOAD_128,
  VEC_LOAD_256,
  VEC_MASKED_LOAD,
  VEC_MASKED_STORE,
  VEC_SPLAT,
  VEC_STORE_128,
  VEC_STORE_256,
  VF_LINEAR,
  VF_NOTRAP,
} from "./mir-types";

class MirVerifyState {
  mod: MirModule;
  fn: MirFunc;
  errOut: ByteBuffer?;
  errCount: i32;

  constructor(mod: MirModule, fn: MirFunc, errOut: ByteBuffer?) {
    this.mod = mod;
    this.fn = fn;
    this.errOut = errOut;
    this.errCount = 0;
  }

  emitErr(tag: u8*, msg: u8*, blockId: i32, instIdx: i32): void {
    this.errCount += 1;
    let b = new ByteBuffer(160);
    b.writeString("mir-verify [" as u8*);
    b.writeString(tag);
    b.writeString("] fn @" as u8*);
    b.writeView(this.fn.nameView());
    if (blockId >= 0) {
      b.writeString(" bb" as u8*);
      b.writeDecimalI32(blockId);
    }
    if (instIdx >= 0) {
      b.writeString(" inst#" as u8*);
      b.writeDecimalI32(instIdx);
    }
    b.writeString(": " as u8*);
    b.writeString(msg);
    if (this.errOut != null) {
      let eo = this.errOut;
      eo.writeBytes(b.data, b.len);
      eo.writeByte(10); // '\n'
    } else {
      b.writeByte(0);
      diagError(b.data as u8*);
    }
  }

  private checkCertId(certId: i32, bid: i32, ii: i32): void {
    unsafe { if (certId <= 0 || certId > this.mod.certCount) {
      this.emitErr("proof" as u8*, "invalid or out-of-bounds certId" as u8*, bid, ii);
    } else if (this.mod.certValid[certId - 1] == 0u8) {
      this.emitErr("proof" as u8*, "referenced certId has been invalidated" as u8*, bid, ii);
    } }
  }

  private isRegionAncestor(anc: i32, desc: i32): bool {
    let cur = desc;
    let steps = 0;
    while (cur >= 0 && cur < this.fn.regCount && steps <= this.fn.regCount) {
      if (cur == anc) return true;
      unsafe { cur = this.fn.regParent[cur]; }
      steps += 1;
    }
    return false;
  }

  private checkRegionEdge(fromBlk: i32, toBlk: i32): void {
    let fn = this.fn;
    unsafe { let r1 = fn.blkRegionId[fromBlk];
    let r2 = fn.blkRegionId[toBlk];
    if (r1 == r2) return;
    if (this.isRegionAncestor(r2, r1)) return;
    if (r2 >= 0 && r2 < fn.regCount && fn.regParent[r2] == r1 && fn.regFirstBlock[r2] == toBlk) return; }
    this.emitErr("region" as u8*, "control-flow edge illegally crosses structured region boundary" as u8*, fromBlk, -1);
  }

  private checkEdgeArgs(fromBlk: i32, toBlk: i32, argStart: i32, argCount: i32, instPos: i32*): void {
    let fn = this.fn;
    unsafe { let pc = fn.blkParamCount[toBlk];
    if (argCount != pc) {
      this.emitErr("region" as u8*, "edge argument count does not match target block parameter count" as u8*, fromBlk, -1);
      return;
    }
    let ps = fn.blkParamStart[toBlk];
    for (let i = 0; i < argCount; i += 1) {
      let av = fn.argPool[argStart + i];
      let pv = fn.argPool[ps + i];
      this.checkUseDom(av, fromBlk, 0x7fffffff, instPos, -1);
      if (av >= 0 && av < fn.valCount && pv >= 0 && pv < fn.valCount) {
        if (!this.mod.typeEquals(fn.valTy[av], fn.valTy[pv])) {
          this.emitErr("type" as u8*, "edge argument type does not match target block parameter type" as u8*, fromBlk, -1);
        }
      }
    } }
  }

  private checkUseDom(v: i32, useBlk: i32, usePos: i32, instPos: i32*, ii: i32): void {
    let fn = this.fn;
    if (v < 0 || v >= fn.valCount) {
      this.emitErr("ssa" as u8*, "operand value ID out of bounds" as u8*, useBlk, ii);
      return;
    }
    unsafe { let defBlk = fn.valDefBlock[v];
    if (defBlk < 0 || defBlk >= fn.blkCount || fn.rpoPos[defBlk] < 0) {
      this.emitErr("ssa" as u8*, "operand defined in unreachable or invalid block" as u8*, useBlk, ii);
      return;
    }
    if (defBlk == useBlk) {
      let defInst = fn.valDefInst[v];
      if (defInst >= 0 && instPos[defInst] >= usePos) {
        this.emitErr("ssa" as u8*, "operand does not dominate its use within block" as u8*, useBlk, ii);
      }
    } else if (!mirDominates(fn, defBlk, useBlk)) {
      this.emitErr("ssa" as u8*, "operand defining block does not dominate use block" as u8*, useBlk, ii);
    } }
  }

  private instEffectMask(ii: i32): i32 {
    let fn = this.fn;
    unsafe { let op = fn.instOp[ii] as i32;
    let flags = fn.instFlags[ii] as i32;
    let dst = fn.instDstVal[ii];
    let eff = EFF_NONE;
    switch (op) {
      case MIR_OP_LOAD:
      case MIR_OP_STACK_LOAD:
      case MIR_OP_GLOBAL_LOAD:
      case MIR_OP_ND_LOAD: {
        eff = EFF_MEM_READ;
        break;
      }
      case MIR_OP_STORE:
      case MIR_OP_STACK_STORE:
      case MIR_OP_GLOBAL_STORE:
      case MIR_OP_ND_STORE:
      case MIR_OP_MEM_COPY:
      case MIR_OP_MEM_FILL:
      case MIR_OP_MEM_ZEROIZE: {
        eff = EFF_MEM_WRITE;
        break;
      }
      case MIR_OP_MEM_GROW: {
        eff = EFF_ALLOC | EFF_MEM_WRITE;
        break;
      }
      case MIR_OP_GC_NEW: {
        eff = EFF_ALLOC;
        break;
      }
      case MIR_OP_GC_GET: {
        eff = EFF_MEM_READ;
        break;
      }
      case MIR_OP_GC_SET: {
        eff = EFF_MEM_WRITE;
        break;
      }
      case MIR_OP_ATOMIC_LOAD:
      case MIR_OP_ATOMIC_STORE:
      case MIR_OP_ATOMIC_RMW:
      case MIR_OP_ATOMIC_CAS:
      case MIR_OP_FENCE: {
        eff = EFF_ATOMIC;
        break;
      }
      case MIR_OP_BARRIER:
      case MIR_OP_SUBGROUP_OP: {
        eff = EFF_BARRIER;
        break;
      }
      case MIR_OP_CALL: {
        let calleeIdx = fn.instExtra[ii];
        if (calleeIdx >= 0 && calleeIdx < this.mod.fnCount) {
          eff = this.mod.getFunc(calleeIdx).effectMask;
        }
        break;
      }
      default: {
        break;
      }
    }
    if (mirOpIsIntDivRem(op)) {
      let notrap = dst >= 0 && dst < fn.valCount && (fn.getValFlags(dst) & VF_NOTRAP) != 0;
      if (!notrap) eff = eff | EFF_TRAP;
    } else if ((op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL) && instOvfMode(flags) == OVF_TRAP) {
      eff = eff | EFF_TRAP;
    }
    return eff; }
  }

  private isLinearValue(v: i32): bool {
    let fn = this.fn;
    if (v < 0 || v >= fn.valCount) return false;
    if ((fn.getValFlags(v) & VF_LINEAR) != 0) return true;
    unsafe { let ty = fn.valTy[v];
    return ty >= 0 && ty < this.mod.tyCount && this.mod.tyKind[ty] == MIR_TY_LINEAR; }
  }

  private verifyLinearBalance(): void {
    let fn = this.fn;
    let mod = this.mod;
    let scMark = scratchMark();
    let linCount = 0;
    unsafe { let valToLin = scratchAlloc((fn.valCount as usize) * 4) as i32*;
    for (let v = 0; v < fn.valCount; v += 1) {
      if (this.isLinearValue(v)) {
        valToLin[v] = linCount;
        linCount += 1;
      } else {
        valToLin[v] = -1;
      }
    }
    if (linCount == 0) {
      scratchReset(scMark);
      return;
    }

    let n = fn.blkCount;
    // Per-block exit state for each linear value: -1=unseen, 0=live, 1=consumed, 2=err
    let totalSlots = n * linCount;
    let inState = scratchAlloc(totalSlots as usize) as i8*;
    let outState = scratchAlloc(totalSlots as usize) as i8*;
    let curState = scratchAlloc(linCount as usize) as i8*;
    for (let i = 0; i < totalSlots; i += 1) {
      inState[i] = -1 as i8;
      outState[i] = -1 as i8;
    }
    for (let li = 0; li < linCount; li += 1) curState[li] = -1 as i8;
    // Function parameters defined at entry block 0 start live.
    for (let p = 0; p < fn.paramCount; p += 1) {
      let pv = fn.paramValStart + p;
      let li = valToLin[pv];
      if (li >= 0) inState[li] = 0 as i8;
    }

    let changed = true;
    let iters = 0;
    while (changed && iters < 32) {
      changed = false;
      iters += 1;
      for (let ri = 0; ri < fn.rpoCount; ri += 1) {
        let bid = fn.rpo[ri];
        let base = bid * linCount;
        if (bid == 0) {
          for (let li = 0; li < linCount; li += 1) {
            curState[li] = inState[li];
          }
        } else {
          for (let li = 0; li < linCount; li += 1) curState[li] = -1 as i8;
          let ps = fn.blkPredStart[bid];
          let pc = fn.blkPredCount[bid];
          for (let pi = 0; pi < pc; pi += 1) {
            let pred = fn.preds[ps + pi];
            let pBase = pred * linCount;
            for (let li = 0; li < linCount; li += 1) {
              let psVal = outState[pBase + li] as i32;
              if (psVal == -1) continue;
              let cv = curState[li] as i32;
              if (cv == -1) {
                curState[li] = psVal as i8;
              } else if (cv != psVal && cv != 2) {
                curState[li] = 2 as i8;
                this.emitErr("linear" as u8*, "linear value consumed inconsistently across control-flow paths" as u8*, bid, -1);
              }
            }
          }
          for (let li = 0; li < linCount; li += 1) inState[base + li] = curState[li];
        }

        // Block parameters start live.
        let bpc = fn.blkParamCount[bid];
        let bps = fn.blkParamStart[bid];
        for (let pi = 0; pi < bpc; pi += 1) {
          let li = valToLin[fn.argPool[bps + pi]];
          if (li >= 0) curState[li] = 0 as i8;
        }

        let ii = fn.blkFirstInst[bid];
        while (ii >= 0) {
          let op = fn.instOp[ii] as i32;
          let dst = fn.instDstVal[ii];
          if (op == MIR_OP_LINEAR_CONSUME) {
            if ((fn.instArgCount[ii] as i32) >= 1) {
              let av = fn.argPool[fn.instArgStart[ii]];
              if (av >= 0 && av < fn.valCount) {
                let li = valToLin[av];
                if (li >= 0) {
                  let cv = curState[li] as i32;
                  if (cv == 1) {
                    this.emitErr("linear" as u8*, "linear value consumed more than once" as u8*, bid, ii);
                    curState[li] = 2 as i8;
                  } else if (cv != 2) {
                    curState[li] = 1 as i8;
                  }
                }
              }
            }
          }
          if (dst >= 0 && dst < fn.valCount) {
            let li = valToLin[dst];
            if (li >= 0) curState[li] = 0 as i8;
          }
          ii = fn.instNext[ii];
        }

        let term = fn.blkTermOp[bid];
        if (term == TERM_RET || term == TERM_YIELD) {
          let rv = fn.blkRetVal[bid];
          if (rv >= 0 && rv < fn.valCount) {
            let rli = valToLin[rv];
            if (rli >= 0) {
              let rcv = curState[rli] as i32;
              if (rcv == 1) {
                this.emitErr("linear" as u8*, "returned linear value was already consumed" as u8*, bid, -1);
                curState[rli] = 2 as i8;
              } else if (rcv != 2) {
                curState[rli] = 1 as i8;
              }
            }
          }
          if (iters == 1 || !changed) {
            for (let li = 0; li < linCount; li += 1) {
              if ((curState[li] as i32) == 0) {
                this.emitErr("linear" as u8*, "linear value leaked without consumption" as u8*, bid, -1);
                curState[li] = 2 as i8;
              }
            }
          }
        }

        for (let li = 0; li < linCount; li += 1) {
          if (outState[base + li] != curState[li]) {
            outState[base + li] = curState[li];
            changed = true;
          }
        }
      }
    } }
    scratchReset(scMark);
    if (mod.tyCount < 0) return;
  }

  private verifyConstantTimeSecurity(): void {
    let secErrs = mirAnalyzeSecurity(this.mod, this.fn, this.errOut);
    if (secErrs > 0) this.errCount += secErrs;
  }

  run(): i32 {
    let fn = this.fn;
    let mod = this.mod;
    if (fn.blkCount <= 0) return 0;

    mirAnalyzeFunc(fn);

    // 2a. Check region parent chains are acyclic and valid.
    for (let r = 0; r < fn.regCount; r += 1) {
      let cur = r;
      let steps = 0;
      let ok = false;
      while (steps <= fn.regCount) {
        unsafe { let p = fn.regParent[cur];
        if (p == -1) {
          ok = true;
          break;
        }
        if (p < 0 || p >= fn.regCount) break;
        cur = p; }
        steps += 1;
      }
      if (!ok) {
        this.emitErr("region" as u8*, "region parent chain is cyclic or invalid" as u8*, -1, -1);
      }
      // 4b. Region effect mask must be subset of enclosing function effect mask.
      unsafe { if ((fn.regEffectMask[r] & ~fn.effectMask) != 0) {
        this.emitErr("effect" as u8*, "region effectMask exceeds enclosing function effectMask" as u8*, -1, -1);
      } }
    }

    let scMark = scratchMark();
    // Build per-instruction position index inside each block.
    unsafe { let instPos = scratchAlloc((fn.instCount + 1) as usize * 4) as i32*;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let r = fn.blkRegionId[bi];
      if (r < 0 || r >= fn.regCount) {
        this.emitErr("region" as u8*, "block regionId out of bounds" as u8*, bi, -1);
      }
      let pos = 0;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        instPos[ii] = pos;
        pos += 1;
        ii = fn.instNext[ii];
      }
    }

    let maxSuccCap = 2 + fn.switchCount;
    let succBuf = scratchAlloc((maxSuccCap as usize) * 4) as i32*;

    // Walk reachable blocks for invariants 1, 2, 4, 5, 7.
    for (let ri = 0; ri < fn.rpoCount; ri += 1) {
      let bid = fn.rpo[ri];
      let regId = fn.blkRegionId[bid];
      let regEff = fn.regEffectMask[regId] if (regId >= 0 && regId < fn.regCount) else 0;
      let regUnif = fn.regUniformity[regId] if (regId >= 0 && regId < fn.regCount) else UNIF_WORKGROUP;

      let ii = fn.blkFirstInst[bid];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let ty = fn.instTy[ii];
        let dst = fn.instDstVal[ii];
        let ac = fn.instArgCount[ii] as i32;
        let as0 = fn.instArgStart[ii];
        let pos = instPos[ii];

        if (ty < 0 || ty >= mod.tyCount) {
          this.emitErr("type" as u8*, "instruction type ID out of bounds" as u8*, bid, ii);
        }

        // Check dominance of all operands.
        for (let ai = 0; ai < ac; ai += 1) {
          this.checkUseDom(fn.argPool[as0 + ai], bid, pos, instPos, ii);
        }

        // 1b. Opcode-specific type checks.
        if (op == MIR_OP_ICMP || op == MIR_OP_FCMP) {
          if (ty != TY_MIR_BOOL) {
            this.emitErr("type" as u8*, "comparison result must be bool" as u8*, bid, ii);
          }
          if (ac != 2) {
            this.emitErr("type" as u8*, "comparison requires 2 operands" as u8*, bid, ii);
          }
        } else if (op == MIR_OP_SELECT || op == MIR_OP_SELECT_CT) {
          if (ac != 3) {
            this.emitErr("type" as u8*, "select requires 3 operands" as u8*, bid, ii);
          } else {
            let cv = fn.argPool[as0];
            let tv = fn.argPool[as0 + 1];
            let fv = fn.argPool[as0 + 2];
            if (cv >= 0 && cv < fn.valCount && !mod.isIntLikeType(fn.valTy[cv])) {
              this.emitErr("type" as u8*, "select condition must be bool or integer" as u8*, bid, ii);
            }
            if (tv >= 0 && tv < fn.valCount && !mod.typeEquals(fn.valTy[tv], ty)) {
              this.emitErr("type" as u8*, "select true arm type mismatch" as u8*, bid, ii);
            }
            if (fv >= 0 && fv < fn.valCount && !mod.typeEquals(fn.valTy[fv], ty)) {
              this.emitErr("type" as u8*, "select false arm type mismatch" as u8*, bid, ii);
            }
          }
        } else if (mirOpIsIntBinary(op) || mirOpIsFloatBinary(op)) {
          if (ac != 2) {
            this.emitErr("type" as u8*, "binary op requires 2 operands" as u8*, bid, ii);
          } else {
            let a0 = fn.argPool[as0];
            let a1 = fn.argPool[as0 + 1];
            if (a0 >= 0 && a0 < fn.valCount && !mod.typeEquals(fn.valTy[a0], ty)) {
              this.emitErr("type" as u8*, "binary lhs type mismatch" as u8*, bid, ii);
            }
            if (a1 >= 0 && a1 < fn.valCount && !mod.typeEquals(fn.valTy[a1], ty)) {
              this.emitErr("type" as u8*, "binary rhs type mismatch" as u8*, bid, ii);
            }
          }
        } else if (op == MIR_OP_NEG || op == MIR_OP_BITNOT || op == MIR_OP_LNOT || op == MIR_OP_FNEG || op == MIR_OP_COPY) {
          if (ac != 1) {
            this.emitErr("type" as u8*, "unary op requires 1 operand" as u8*, bid, ii);
          } else {
            let a0 = fn.argPool[as0];
            if (a0 >= 0 && a0 < fn.valCount && !mod.typeEquals(fn.valTy[a0], ty)) {
              this.emitErr("type" as u8*, "unary operand type mismatch" as u8*, bid, ii);
            }
          }
        } else if (op == MIR_OP_FMA) {
          if (ac != 3) this.emitErr("type" as u8*, "fma requires 3 operands" as u8*, bid, ii);
        } else if (op == MIR_OP_STACK_LOAD || op == MIR_OP_STACK_STORE) {
          if (ac < 1) {
            this.emitErr("type" as u8*, "stack memory op requires slot pointer operand" as u8*, bid, ii);
          } else {
            let slotV = fn.argPool[as0];
            if (slotV >= 0 && slotV < fn.valCount && mod.tyKind[fn.valTy[slotV]] != MIR_TY_PTR) {
              this.emitErr("type" as u8*, "stack memory op operand 0 must be ptr" as u8*, bid, ii);
            }
          }
        } else if (op == MIR_OP_GLOBAL_LOAD || op == MIR_OP_GLOBAL_STORE) {
          let gid = fn.instExtra[ii];
          if (gid < 0 || gid >= mod.globalCount) {
            this.emitErr("type" as u8*, "global ID out of bounds" as u8*, bid, ii);
          }
        } else if (op == MIR_OP_CALL) {
          let calleeIdx = fn.instExtra[ii];
          if (calleeIdx < 0 || calleeIdx >= mod.fnCount) {
            this.emitErr("type" as u8*, "call callee index out of bounds" as u8*, bid, ii);
          } else {
            let callee = mod.getFunc(calleeIdx);
            let isVarImp = callee.linkage == LINK_IMPORT && (callee.fnFlags & FN_FLAG_VARIADIC) != 0;
            if (ac != callee.paramCount && !(isVarImp && ac >= callee.paramCount)) {
              this.emitErr("type" as u8*, "call argument count mismatch" as u8*, bid, ii);
            } else {
              let chkCnt = callee.paramCount if isVarImp else ac;
              for (let pi = 0; pi < chkCnt; pi += 1) {
                let av = fn.argPool[as0 + pi];
                let pt = callee.valTy[callee.paramValStart + pi];
                if (av >= 0 && av < fn.valCount && !mod.typeEquals(fn.valTy[av], pt)) {
                  this.emitErr("type" as u8*, "call argument type mismatch" as u8*, bid, ii);
                }
              }
            }
            if (!mod.typeEquals(ty, callee.retTy)) {
              this.emitErr("type" as u8*, "call result type does not match callee return type" as u8*, bid, ii);
            }
          }
        } else if (op == MIR_OP_PROVED_GUARD) {
          // 7. Proof integrity for proved_guard
          this.checkCertId(fn.instExtra[ii], bid, ii);
        } else if (op == MIR_OP_VEC_OP) {
          let sub = fn.instExtra[ii];
          if (sub == VEC_LOAD_128 || sub == VEC_LOAD_256) {
            if (ac < 1) {
              this.emitErr("type" as u8*, "vec load requires pointer operand" as u8*, bid, ii);
            }
            if (ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] != MIR_TY_VEC) {
              this.emitErr("type" as u8*, "vec load result must be vec" as u8*, bid, ii);
            }
          } else if (sub == VEC_STORE_128 || sub == VEC_STORE_256) {
            if (ac < 2) {
              this.emitErr("type" as u8*, "vec store requires pointer and value operands" as u8*, bid, ii);
            } else {
              let vv = fn.argPool[as0 + 1];
              if (vv >= 0 && vv < fn.valCount) {
                let vt = fn.valTy[vv];
                if (vt >= 0 && vt < mod.tyCount && mod.tyKind[vt] != MIR_TY_VEC) {
                  this.emitErr("type" as u8*, "vec store value must be vec" as u8*, bid, ii);
                }
              }
            }
          } else if (sub == VEC_SPLAT) {
            if (ac < 1) {
              this.emitErr("type" as u8*, "vec splat requires scalar operand" as u8*, bid, ii);
            } else {
              let sv = fn.argPool[as0];
              if (sv >= 0 && sv < fn.valCount) {
                let st = fn.valTy[sv];
                if (st >= 0 && st < mod.tyCount && mod.tyKind[st] == MIR_TY_VEC) {
                  this.emitErr("type" as u8*, "vec splat operand must be scalar" as u8*, bid, ii);
                }
              }
            }
            if (ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] != MIR_TY_VEC) {
              this.emitErr("type" as u8*, "vec splat result must be vec" as u8*, bid, ii);
            }
          } else if (sub == VEC_MASKED_LOAD) {
            if (ac < 2) {
              this.emitErr("type" as u8*, "vec masked load requires at least 2 operands" as u8*, bid, ii);
            } else {
              for (let ai = 1; ai < ac; ai += 1) {
                let av = fn.argPool[as0 + ai];
                if (av >= 0 && av < fn.valCount) {
                  let vt = fn.valTy[av];
                  if (vt >= 0 && vt < mod.tyCount && mod.tyKind[vt] != MIR_TY_VEC) {
                    this.emitErr("type" as u8*, "vec masked load operand must be vec" as u8*, bid, ii);
                  }
                }
              }
            }
          } else if (sub == VEC_MASKED_STORE) {
            if (ac < 3) {
              this.emitErr("type" as u8*, "vec masked store requires 3 operands" as u8*, bid, ii);
            } else {
              for (let ai = 1; ai < 3; ai += 1) {
                let av = fn.argPool[as0 + ai];
                if (av >= 0 && av < fn.valCount) {
                  let vt = fn.valTy[av];
                  if (vt >= 0 && vt < mod.tyCount && mod.tyKind[vt] != MIR_TY_VEC) {
                    this.emitErr("type" as u8*, "vec masked store operand must be vec" as u8*, bid, ii);
                  }
                }
              }
            }
          } else if (sub == VEC_EXTRACT) {
            if (ac < 1) {
              this.emitErr("type" as u8*, "vec extract requires vector operand" as u8*, bid, ii);
            } else {
              let vv = fn.argPool[as0];
              if (vv >= 0 && vv < fn.valCount) {
                let vt = fn.valTy[vv];
                if (vt >= 0 && vt < mod.tyCount && mod.tyKind[vt] != MIR_TY_VEC) {
                  this.emitErr("type" as u8*, "vec extract operand must be vec" as u8*, bid, ii);
                }
              }
            }
          } else {
            for (let ai = 0; ai < ac; ai += 1) {
              let av = fn.argPool[as0 + ai];
              if (av >= 0 && av < fn.valCount) {
                let vt = fn.valTy[av];
                if (vt >= 0 && vt < mod.tyCount && mod.tyKind[vt] != MIR_TY_VEC) {
                  this.emitErr("type" as u8*, "vec op operand must be vec" as u8*, bid, ii);
                }
              }
            }
          }
        } else if (op == MIR_OP_GC_NEW) {
          let sIdx = fn.instExtra[ii];
          if (sIdx < 0 || sIdx >= mod.structCount) {
            this.emitErr("type" as u8*, "gc.new struct index out of bounds" as u8*, bid, ii);
          } else {
            if (mod.tyKind[ty] != MIR_TY_GCREF || mod.tyExtraStart[ty] != sIdx) {
              this.emitErr("type" as u8*, "gc.new result must be gcref for target struct" as u8*, bid, ii);
            }
            let fc = mod.structFieldCount[sIdx];
            if (ac != fc) {
              this.emitErr("type" as u8*, "gc.new field argument count mismatch" as u8*, bid, ii);
            } else {
              let fs = mod.structFieldStart[sIdx];
              for (let fi = 0; fi < fc; fi += 1) {
                let av = fn.argPool[as0 + fi];
                if (av >= 0 && av < fn.valCount && !mod.typeEquals(fn.valTy[av], mod.fieldTy[fs + fi])) {
                  this.emitErr("type" as u8*, "gc.new field argument type mismatch" as u8*, bid, ii);
                }
              }
            }
          }
        } else if (op == MIR_OP_GC_GET) {
          if (ac != 1) {
            this.emitErr("type" as u8*, "gc.get requires 1 operand" as u8*, bid, ii);
          } else {
            let objV = fn.argPool[as0];
            if (objV >= 0 && objV < fn.valCount) {
              let objTy = fn.valTy[objV];
              if (objTy < 0 || objTy >= mod.tyCount || mod.tyKind[objTy] != MIR_TY_GCREF) {
                this.emitErr("type" as u8*, "gc.get operand must be gcref" as u8*, bid, ii);
              } else {
                let sIdx = mod.tyExtraStart[objTy];
                let fIdx = fn.instExtra[ii];
                if (sIdx < 0 || sIdx >= mod.structCount || fIdx < 0 || fIdx >= mod.structFieldCount[sIdx]) {
                  this.emitErr("type" as u8*, "gc.get field index out of bounds" as u8*, bid, ii);
                } else if (!mod.typeEquals(ty, mod.fieldTy[mod.structFieldStart[sIdx] + fIdx])) {
                  this.emitErr("type" as u8*, "gc.get result type does not match field type" as u8*, bid, ii);
                }
              }
            }
          }
        } else if (op == MIR_OP_GC_SET) {
          if (ac != 2) {
            this.emitErr("type" as u8*, "gc.set requires 2 operands" as u8*, bid, ii);
          } else if (ty != TY_MIR_VOID) {
            this.emitErr("type" as u8*, "gc.set result must be void" as u8*, bid, ii);
          } else {
            let objV = fn.argPool[as0];
            let valV = fn.argPool[as0 + 1];
            if (objV >= 0 && objV < fn.valCount) {
              let objTy = fn.valTy[objV];
              if (objTy < 0 || objTy >= mod.tyCount || mod.tyKind[objTy] != MIR_TY_GCREF) {
                this.emitErr("type" as u8*, "gc.set operand 0 must be gcref" as u8*, bid, ii);
              } else {
                let sIdx = mod.tyExtraStart[objTy];
                let fIdx = fn.instExtra[ii];
                if (sIdx < 0 || sIdx >= mod.structCount || fIdx < 0 || fIdx >= mod.structFieldCount[sIdx]) {
                  this.emitErr("type" as u8*, "gc.set field index out of bounds" as u8*, bid, ii);
                } else if (valV >= 0 && valV < fn.valCount && !mod.typeEquals(fn.valTy[valV], mod.fieldTy[mod.structFieldStart[sIdx] + fIdx])) {
                  this.emitErr("type" as u8*, "gc.set value type does not match field type" as u8*, bid, ii);
                }
              }
            }
          }
        }

        // 4a. Effect containment
        let instEff = this.instEffectMask(ii);
        if ((instEff & ~regEff) != 0) {
          this.emitErr("effect" as u8*, "instruction effect exceeds enclosing region effectMask" as u8*, bid, ii);
        }

        // 5. GPU Uniformity
        if (op == MIR_OP_BARRIER && regUnif != UNIF_WORKGROUP) {
          this.emitErr("uniformity" as u8*, "barrier requires workgroup-uniform region" as u8*, bid, ii);
        } else if (op == MIR_OP_SUBGROUP_OP && regUnif != UNIF_WORKGROUP && regUnif != UNIF_SUBGROUP) {
          this.emitErr("uniformity" as u8*, "subgroup op requires workgroup- or subgroup-uniform region" as u8*, bid, ii);
        }

        // 7b. VerifyMeta cert integrity
        if (fn.hasVerifyMeta != 0 && dst >= 0 && dst < fn.vmCap && fn.vmCertId[dst] > 0) {
          this.checkCertId(fn.vmCertId[dst], bid, ii);
        }

        ii = fn.instNext[ii];
      }

      // Check block terminator
      let term = fn.blkTermOp[bid];
      if (term == TERM_NONE) {
        this.emitErr("ssa" as u8*, "reachable block is missing a terminator" as u8*, bid, -1);
      } else if (term == TERM_JMP) {
        let s0 = fn.blkSucc0[bid];
        if (s0 < 0 || s0 >= fn.blkCount) {
          this.emitErr("region" as u8*, "jmp target block out of bounds" as u8*, bid, -1);
        } else {
          this.checkRegionEdge(bid, s0);
          this.checkEdgeArgs(bid, s0, fn.blkArg0Start[bid], fn.blkArg0Count[bid], instPos);
        }
      } else if (term == TERM_BR) {
        let cv = fn.blkCondVal[bid];
        this.checkUseDom(cv, bid, 0x7fffffff, instPos, -1);
        if (cv >= 0 && cv < fn.valCount && !mod.isIntLikeType(fn.valTy[cv])) {
          this.emitErr("type" as u8*, "br condition must be bool or integer" as u8*, bid, -1);
        }
        let s0 = fn.blkSucc0[bid];
        let s1 = fn.blkSucc1[bid];
        if (s0 < 0 || s0 >= fn.blkCount) {
          this.emitErr("region" as u8*, "br then target block out of bounds" as u8*, bid, -1);
        } else {
          this.checkRegionEdge(bid, s0);
          this.checkEdgeArgs(bid, s0, fn.blkArg0Start[bid], fn.blkArg0Count[bid], instPos);
        }
        if (s1 < 0 || s1 >= fn.blkCount) {
          this.emitErr("region" as u8*, "br else target block out of bounds" as u8*, bid, -1);
        } else {
          this.checkRegionEdge(bid, s1);
          this.checkEdgeArgs(bid, s1, fn.blkArg1Start[bid], fn.blkArg1Count[bid], instPos);
        }
      } else if (term == TERM_SWITCH) {
        let cv = fn.blkCondVal[bid];
        this.checkUseDom(cv, bid, 0x7fffffff, instPos, -1);
        if (cv >= 0 && cv < fn.valCount && !mod.isIntLikeType(fn.valTy[cv])) {
          this.emitErr("type" as u8*, "switch condition must be integer or bool" as u8*, bid, -1);
        }
        let defBlk = fn.blkSucc0[bid];
        if (defBlk < 0 || defBlk >= fn.blkCount) {
          this.emitErr("region" as u8*, "switch default target out of bounds" as u8*, bid, -1);
        } else {
          this.checkRegionEdge(bid, defBlk);
        }
        let ss = fn.blkSwitchStart[bid];
        let sc = fn.blkSwitchCount[bid];
        for (let ci = 0; ci < sc; ci += 1) {
          let tgt = fn.switchTargets[ss + ci];
          if (tgt < 0 || tgt >= fn.blkCount) {
            this.emitErr("region" as u8*, "switch case target out of bounds" as u8*, bid, -1);
          } else {
            this.checkRegionEdge(bid, tgt);
          }
        }
      } else if (term == TERM_RET) {
        let rv = fn.blkRetVal[bid];
        if (fn.retTy == TY_MIR_VOID) {
          if (rv >= 0) {
            this.emitErr("type" as u8*, "void function must not return a value" as u8*, bid, -1);
          }
        } else if (rv < 0) {
          this.emitErr("type" as u8*, "non-void function must return a value" as u8*, bid, -1);
        } else {
          this.checkUseDom(rv, bid, 0x7fffffff, instPos, -1);
          if (rv < fn.valCount && !mod.typeEquals(fn.valTy[rv], fn.retTy)) {
            this.emitErr("type" as u8*, "return value type mismatch" as u8*, bid, -1);
          }
        }
      } else if (term == TERM_YIELD) {
        let yv = fn.blkRetVal[bid];
        if (yv >= 0) {
          this.checkUseDom(yv, bid, 0x7fffffff, instPos, -1);
        }
      }
      // Keep succBuf live check clean
      if (succBuf as usize == 0) return this.errCount;
      // Suppress unused-import warnings for constant helpers
      if (opKeepUnused(0)) return this.errCount;
    } }

    // 3. Linear resource balance
    this.verifyLinearBalance();

    // 6. Constant-time security lattice
    this.verifyConstantTimeSecurity();

    // 5b. Forward GPU uniformity analysis on CC_KERNEL functions
    if (fn.cc == CC_KERNEL) {
      this.errCount += mirAnalyzeUniformity(mod, fn, this.errOut);
    }

    scratchReset(scMark);
    return this.errCount;
  }
}

function opKeepUnused(x: i32): bool {
  return x == MIR_OP_CONST_INT && x == MIR_OP_CONST_FLOAT && x == MIR_OP_CONST_BOOL &&
    x == MIR_OP_CONST_NULL && x == MIR_OP_STR_ADDR && x == MIR_OP_FN_ADDR && false;
}

export function verifyMir(mod: MirModule, errOut: ByteBuffer?): i32 {
  let totalErrors = 0;
  let st: MirVerifyState? = null;
  for (let i = 0; i < mod.fnCount; i += 1) {
    let fn = mod.getFunc(i);
    if (fn.blkCount > 0) {
      let curSt = st;
      if (curSt == null) {
        let created = new MirVerifyState(mod, fn, errOut);
        st = created;
        totalErrors += created.run();
      } else {
        curSt.fn = fn;
        curSt.errCount = 0;
        totalErrors += curSt.run();
      }
    }
  }
  return totalErrors;
}
