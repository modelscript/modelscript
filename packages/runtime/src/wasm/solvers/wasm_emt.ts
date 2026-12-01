// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Native WebAssembly EMT Companion Circuit Solver Kernel.
 *
 * Implements Dommel's companion circuit algorithm for microsecond EMT simulation
 * entirely within WebAssembly linear memory with zero GC allocations.
 *
 * Academic Citations:
 *   - Dommel, H. W. (1969). "Digital Computer Solution of Electromagnetic Transients in
 *     Single-and Multiphase Networks." IEEE Transactions on Power Apparatus and Systems,
 *     PAS-88(4), pp. 388–399. DOI: 10.1109/TPAS.1969.292452.
 */

export {
  EMT_BRANCH_TYPE_RESISTOR,
  EMT_BRANCH_TYPE_INDUCTOR,
  EMT_BRANCH_TYPE_CAPACITOR,
  EMT_BRANCH_TYPE_PARALLEL_RLC,
  EMT_BRANCH_TYPE_SERIES_RLC,
  EMT_SOURCE_TYPE_AC_VOLTAGE,
  EMT_SOURCE_TYPE_DC_VOLTAGE,
  EMT_SOURCE_TYPE_AC_CURRENT,
  EMT_SOURCE_TYPE_DC_CURRENT,
} from "./emt/emt_constants";
export { WasmEmtSolver } from "./emt/emt_solver";
export * from "./emt/emt_c_abi";
