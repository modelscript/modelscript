// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WebAssembly Zero-Copy Signal Temporal Logic (STL) RPN/Bytecode Formula Evaluator.
 *
 * Evaluates arbitrary nested STL trees compiled to flat Reverse Polish Notation (RPN)
 * bytecode directly over linear-memory trajectory buffers `(timePtr, trajPtr, numSteps, numOuts)`
 * by calling `stl_eval_always`, `stl_eval_eventually`, and `stl_eval_until` from `./stl_monitor`
 * without copying trajectories back to the JS host.
 *
 * Bytecode Format (`opsPtr` = i32 array, `constsPtr` = f64 constant pool):
 *   - `STL_OP_PRED_LT`           [1, sigIdx, threshConstIdx]              => thresh - sig
 *   - `STL_OP_PRED_LTE`          [2, sigIdx, threshConstIdx]              => thresh - sig
 *   - `STL_OP_PRED_GT`           [3, sigIdx, threshConstIdx]              => sig - thresh
 *   - `STL_OP_PRED_GTE`          [4, sigIdx, threshConstIdx]              => sig - thresh
 *   - `STL_OP_PRED_ABS_DIFF_LTE` [5, sigIdxA, sigIdxB, tolConstIdx]       => tol - |sigA - sigB|
 *   - `STL_OP_NOT`               [6]                                      => -a
 *   - `STL_OP_AND`               [7]                                      => min(a, b)
 *   - `STL_OP_OR`                [8]                                      => max(a, b)
 *   - `STL_OP_IMPLIES`           [9]                                      => max(-a, b)
 *   - `STL_OP_ALWAYS`            [10, aConstIdx, bConstIdx]               => Always[a,b](phi)
 *   - `STL_OP_EVENTUALLY`        [11, aConstIdx, bConstIdx]               => Eventually[a,b](phi)
 *   - `STL_OP_UNTIL`             [12, aConstIdx, bConstIdx]               => phi1 Until[a,b] phi2
 */

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";
import { stl_eval_always, stl_eval_eventually, stl_eval_until } from "./stl_monitor";

export const STL_OP_PRED_LT: i32 = 1;
export const STL_OP_PRED_LTE: i32 = 2;
export const STL_OP_PRED_GT: i32 = 3;
export const STL_OP_PRED_GTE: i32 = 4;
export const STL_OP_PRED_ABS_DIFF_LTE: i32 = 5;
export const STL_OP_NOT: i32 = 6;
export const STL_OP_AND: i32 = 7;
export const STL_OP_OR: i32 = 8;
export const STL_OP_IMPLIES: i32 = 9;
export const STL_OP_ALWAYS: i32 = 10;
export const STL_OP_EVENTUALLY: i32 = 11;
export const STL_OP_UNTIL: i32 = 12;

/**
 * Computes the required scratch buffer byte length for `stl_eval_rpn_tree`.
 */
export function stl_rpn_scratch_bytes(numSteps: i32, maxStackDepth: i32): usize {
  let n = numSteps > 0 ? numSteps : 1;
  let slots = maxStackDepth > 0 ? maxStackDepth + 1 : 17;
  // slots * n * 8 bytes for f64 trajectory robustness buffers + 2 * slots * 4 bytes for slot stack & free list
  return ((slots as usize) * (n as usize) * 8) + ((slots as usize) * 8);
}

/**
 * Scans an RPN bytecode buffer to determine the maximum stack depth required.
 */
export function stl_rpn_compute_max_depth(opsPtr: usize, opsLen: i32): i32 {
  if (opsPtr == 0 || opsLen <= 0) return 1;
  let pc: i32 = 0;
  let depth: i32 = 0;
  let maxDepth: i32 = 1;

  while (pc < opsLen) {
    let op = load<i32>(opsPtr + ((pc as usize) << 2));
    pc++;
    if (
      op == STL_OP_PRED_LT ||
      op == STL_OP_PRED_LTE ||
      op == STL_OP_PRED_GT ||
      op == STL_OP_PRED_GTE
    ) {
      pc += 2;
      depth++;
      if (depth > maxDepth) maxDepth = depth;
    } else if (op == STL_OP_PRED_ABS_DIFF_LTE) {
      pc += 3;
      depth++;
      if (depth > maxDepth) maxDepth = depth;
    } else if (op == STL_OP_NOT) {
      // stack depth unchanged
    } else if (op == STL_OP_AND || op == STL_OP_OR || op == STL_OP_IMPLIES) {
      if (depth > 0) depth--;
    } else if (op == STL_OP_ALWAYS || op == STL_OP_EVENTUALLY) {
      pc += 2;
      // needs 1 extra temp slot during evaluation: depth + 1 total
      if (depth + 1 > maxDepth) maxDepth = depth + 1;
    } else if (op == STL_OP_UNTIL) {
      pc += 2;
      // pops 2, pushes 1, needs 1 non-aliased output slot
      if (depth + 1 > maxDepth) maxDepth = depth + 1;
      if (depth > 0) depth--;
    } else {
      break;
    }
  }
  return maxDepth;
}

/**
 * Evaluates a flat RPN/bytecode STL formula directly over a linear-memory trajectory buffer.
 *
 * @param timePtr Pointer to f64[numSteps] timestamps
 * @param trajPtr Pointer to f64[numSteps * numOuts] row-major trajectory matrix
 * @param numSteps Number of trajectory samples
 * @param numOuts Number of output signals per sample
 * @param opsPtr Pointer to i32[opsLen] RPN instruction stream
 * @param opsLen Number of i32 words in `opsPtr`
 * @param constsPtr Pointer to f64 constant pool (thresholds, tolerances, temporal bounds [a, b])
 * @param scratchPtr Optional pre-allocated scratch buffer (`stl_rpn_scratch_bytes`); 0 auto-allocates & frees
 * @param maxStackDepth Max stack depth hint (<= 0 auto-computes from `opsPtr`)
 * @param outSummaryPtr Optional f64[4] summary output: [rho0, minRho, firstViolationTime, minRhoTime]
 * @returns Scalar STL robustness `rho` at t = 0 (step 0)
 */
export function stl_eval_rpn_tree(
  timePtr: usize,
  trajPtr: usize,
  numSteps: i32,
  numOuts: i32,
  opsPtr: usize,
  opsLen: i32,
  constsPtr: usize,
  scratchPtr: usize = 0,
  maxStackDepth: i32 = 0,
  outSummaryPtr: usize = 0,
): f64 {
  if (numSteps <= 0 || numOuts <= 0 || timePtr == 0 || trajPtr == 0 || opsPtr == 0 || opsLen <= 0) {
    if (outSummaryPtr != 0) {
      store<f64>(outSummaryPtr, 0.0);
      store<f64>(outSummaryPtr + 8, 0.0);
      store<f64>(outSummaryPtr + 16, -1.0);
      store<f64>(outSummaryPtr + 24, 0.0);
    }
    return 0.0;
  }

  let requiredDepth = maxStackDepth > 0 ? maxStackDepth : stl_rpn_compute_max_depth(opsPtr, opsLen);
  if (requiredDepth < 2) requiredDepth = 2;
  let numSlots: i32 = requiredDepth + 1;
  let nU = numSteps as usize;
  let slotBytes = nU << 3;
  let totalBufBytes = (numSlots as usize) * slotBytes;

  let ownAlloc = false;
  let workPtr = scratchPtr;
  if (workPtr == 0) {
    let allocSize = stl_rpn_scratch_bytes(numSteps, requiredDepth);
    workPtr = atomicChunkAlloc(allocSize as u32) as usize;
    if (workPtr == 0) return 0.0;
    ownAlloc = true;
  }

  // Metadata arrays at end of scratch buffer: stackSlots[numSlots] + freeSlots[numSlots]
  let stackSlotsPtr = workPtr + totalBufBytes;
  let freeSlotsPtr = stackSlotsPtr + ((numSlots as usize) << 2);

  for (let s: i32 = 0; s < numSlots; s++) {
    store<i32>(freeSlotsPtr + ((s as usize) << 2), s);
  }
  let freeTop: i32 = numSlots;
  let sp: i32 = 0;
  let pc: i32 = 0;

  while (pc < opsLen) {
    let op = load<i32>(opsPtr + ((pc as usize) << 2));
    pc++;

    if (
      op == STL_OP_PRED_LT ||
      op == STL_OP_PRED_LTE ||
      op == STL_OP_PRED_GT ||
      op == STL_OP_PRED_GTE
    ) {
      let sigIdx = load<i32>(opsPtr + ((pc as usize) << 2));
      let constIdx = load<i32>(opsPtr + (((pc + 1) as usize) << 2));
      pc += 2;
      if (freeTop <= 0) break;

      let slot = load<i32>(freeSlotsPtr + (((--freeTop) as usize) << 2));
      store<i32>(stackSlotsPtr + (((sp++) as usize) << 2), slot);
      let outBuf = workPtr + (slot as usize) * slotBytes;
      let thresh = constsPtr != 0 ? load<f64>(constsPtr + ((constIdx as usize) << 3)) : 0.0;
      let isUpper = op == STL_OP_PRED_LT || op == STL_OP_PRED_LTE;

      if (sigIdx >= 0 && sigIdx < numOuts) {
        for (let i: i32 = 0; i < numSteps; i++) {
          let sig = load<f64>(trajPtr + ((((i as usize) * (numOuts as usize)) + (sigIdx as usize)) << 3));
          let rho = isUpper ? (thresh - sig) : (sig - thresh);
          store<f64>(outBuf + ((i as usize) << 3), rho);
        }
      } else {
        for (let i: i32 = 0; i < numSteps; i++) {
          store<f64>(outBuf + ((i as usize) << 3), 0.0);
        }
      }
    } else if (op == STL_OP_PRED_ABS_DIFF_LTE) {
      let sigIdxA = load<i32>(opsPtr + ((pc as usize) << 2));
      let sigIdxB = load<i32>(opsPtr + (((pc + 1) as usize) << 2));
      let tolIdx = load<i32>(opsPtr + (((pc + 2) as usize) << 2));
      pc += 3;
      if (freeTop <= 0) break;

      let slot = load<i32>(freeSlotsPtr + (((--freeTop) as usize) << 2));
      store<i32>(stackSlotsPtr + (((sp++) as usize) << 2), slot);
      let outBuf = workPtr + (slot as usize) * slotBytes;
      let tol = constsPtr != 0 ? load<f64>(constsPtr + ((tolIdx as usize) << 3)) : 0.0;

      if (sigIdxA >= 0 && sigIdxA < numOuts && sigIdxB >= 0 && sigIdxB < numOuts) {
        for (let i: i32 = 0; i < numSteps; i++) {
          let rowBase = (i as usize) * (numOuts as usize);
          let va = load<f64>(trajPtr + ((rowBase + (sigIdxA as usize)) << 3));
          let vb = load<f64>(trajPtr + ((rowBase + (sigIdxB as usize)) << 3));
          let rho = tol - Math.abs(va - vb);
          store<f64>(outBuf + ((i as usize) << 3), rho);
        }
      } else {
        for (let i: i32 = 0; i < numSteps; i++) {
          store<f64>(outBuf + ((i as usize) << 3), 0.0);
        }
      }
    } else if (op == STL_OP_NOT) {
      if (sp < 1) break;
      let slot = load<i32>(stackSlotsPtr + (((sp - 1) as usize) << 2));
      let buf = workPtr + (slot as usize) * slotBytes;
      for (let i: i32 = 0; i < numSteps; i++) {
        let off = (i as usize) << 3;
        store<f64>(buf + off, -load<f64>(buf + off));
      }
    } else if (op == STL_OP_AND || op == STL_OP_OR || op == STL_OP_IMPLIES) {
      if (sp < 2) break;
      let rightSlot = load<i32>(stackSlotsPtr + (((--sp) as usize) << 2));
      let leftSlot = load<i32>(stackSlotsPtr + (((sp - 1) as usize) << 2));
      let lBuf = workPtr + (leftSlot as usize) * slotBytes;
      let rBuf = workPtr + (rightSlot as usize) * slotBytes;

      if (op == STL_OP_AND) {
        for (let i: i32 = 0; i < numSteps; i++) {
          let off = (i as usize) << 3;
          let lv = load<f64>(lBuf + off);
          let rv = load<f64>(rBuf + off);
          store<f64>(lBuf + off, lv < rv ? lv : rv);
        }
      } else if (op == STL_OP_OR) {
        for (let i: i32 = 0; i < numSteps; i++) {
          let off = (i as usize) << 3;
          let lv = load<f64>(lBuf + off);
          let rv = load<f64>(rBuf + off);
          store<f64>(lBuf + off, lv > rv ? lv : rv);
        }
      } else {
        // IMPLIES(a, b) = !a || b = max(-a, b)
        for (let i: i32 = 0; i < numSteps; i++) {
          let off = (i as usize) << 3;
          let lv = -load<f64>(lBuf + off);
          let rv = load<f64>(rBuf + off);
          store<f64>(lBuf + off, lv > rv ? lv : rv);
        }
      }
      store<i32>(freeSlotsPtr + (((freeTop++) as usize) << 2), rightSlot);
    } else if (op == STL_OP_ALWAYS || op == STL_OP_EVENTUALLY) {
      let aIdx = load<i32>(opsPtr + ((pc as usize) << 2));
      let bIdx = load<i32>(opsPtr + (((pc + 1) as usize) << 2));
      pc += 2;
      if (sp < 1 || freeTop <= 0) break;

      let a = constsPtr != 0 ? load<f64>(constsPtr + ((aIdx as usize) << 3)) : 0.0;
      let b = constsPtr != 0 ? load<f64>(constsPtr + ((bIdx as usize) << 3)) : 0.0;
      let inSlot = load<i32>(stackSlotsPtr + (((sp - 1) as usize) << 2));
      let outSlot = load<i32>(freeSlotsPtr + (((--freeTop) as usize) << 2));

      let inBuf = workPtr + (inSlot as usize) * slotBytes;
      let outBuf = workPtr + (outSlot as usize) * slotBytes;

      if (op == STL_OP_ALWAYS) {
        stl_eval_always(timePtr, inBuf, numSteps, a, b, outBuf);
      } else {
        stl_eval_eventually(timePtr, inBuf, numSteps, a, b, outBuf);
      }

      store<i32>(stackSlotsPtr + (((sp - 1) as usize) << 2), outSlot);
      store<i32>(freeSlotsPtr + (((freeTop++) as usize) << 2), inSlot);
    } else if (op == STL_OP_UNTIL) {
      let aIdx = load<i32>(opsPtr + ((pc as usize) << 2));
      let bIdx = load<i32>(opsPtr + (((pc + 1) as usize) << 2));
      pc += 2;
      if (sp < 2 || freeTop <= 0) break;

      let a = constsPtr != 0 ? load<f64>(constsPtr + ((aIdx as usize) << 3)) : 0.0;
      let b = constsPtr != 0 ? load<f64>(constsPtr + ((bIdx as usize) << 3)) : 0.0;
      let rightSlot = load<i32>(stackSlotsPtr + (((--sp) as usize) << 2));
      let leftSlot = load<i32>(stackSlotsPtr + (((sp - 1) as usize) << 2));
      let outSlot = load<i32>(freeSlotsPtr + (((--freeTop) as usize) << 2));

      let lBuf = workPtr + (leftSlot as usize) * slotBytes;
      let rBuf = workPtr + (rightSlot as usize) * slotBytes;
      let outBuf = workPtr + (outSlot as usize) * slotBytes;

      stl_eval_until(timePtr, lBuf, rBuf, numSteps, a, b, outBuf);

      store<i32>(stackSlotsPtr + (((sp - 1) as usize) << 2), outSlot);
      store<i32>(freeSlotsPtr + (((freeTop++) as usize) << 2), rightSlot);
      store<i32>(freeSlotsPtr + (((freeTop++) as usize) << 2), leftSlot);
    } else {
      break;
    }
  }

  let rho0: f64 = 0.0;
  let minRho: f64 = 0.0;
  let firstViolationTime: f64 = -1.0;
  let minRhoTime: f64 = load<f64>(timePtr);

  if (sp > 0) {
    let rootSlot = load<i32>(stackSlotsPtr + (((sp - 1) as usize) << 2));
    let rootBuf = workPtr + (rootSlot as usize) * slotBytes;
    rho0 = load<f64>(rootBuf);
    minRho = rho0;
    if (rho0 < 0.0) {
      firstViolationTime = load<f64>(timePtr);
    }

    if (outSummaryPtr != 0) {
      for (let i: i32 = 1; i < numSteps; i++) {
        let rv = load<f64>(rootBuf + ((i as usize) << 3));
        if (rv < minRho) {
          minRho = rv;
          minRhoTime = load<f64>(timePtr + ((i as usize) << 3));
        }
        if (firstViolationTime < 0.0 && rv < 0.0) {
          firstViolationTime = load<f64>(timePtr + ((i as usize) << 3));
        }
      }
    }
  }

  if (outSummaryPtr != 0) {
    store<f64>(outSummaryPtr, rho0);
    store<f64>(outSummaryPtr + 8, minRho);
    store<f64>(outSummaryPtr + 16, firstViolationTime);
    store<f64>(outSummaryPtr + 24, minRhoTime);
  }

  if (ownAlloc) {
    atomicChunkFree(workPtr);
  }

  return rho0;
}
