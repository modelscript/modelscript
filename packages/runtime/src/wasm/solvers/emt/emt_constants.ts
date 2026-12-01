// SPDX-License-Identifier: AGPL-3.0-or-later

/** Branch type code for a pure resistor ($R$). */
export const EMT_BRANCH_TYPE_RESISTOR: u32 = 1;
/** Branch type code for a pure or series-damped inductor ($L$ or $R$-$L$). */
export const EMT_BRANCH_TYPE_INDUCTOR: u32 = 2;
/** Branch type code for a pure capacitor ($C$). */
export const EMT_BRANCH_TYPE_CAPACITOR: u32 = 3;
/** Branch type code for a general parallel $R$-$L$-$C$ branch. */
export const EMT_BRANCH_TYPE_PARALLEL_RLC: u32 = 4;
/** Branch type code for a series $R$-$L$-$C$ or $R$-$C$ branch ($C > 0$ and $(L > 0$ or $R > 0)$). */
export const EMT_BRANCH_TYPE_SERIES_RLC: u32 = 5;

/** Source type code for a sinusoidal AC Norton voltage source. */
export const EMT_SOURCE_TYPE_AC_VOLTAGE: u32 = 1;
/** Source type code for a constant DC Norton voltage source. */
export const EMT_SOURCE_TYPE_DC_VOLTAGE: u32 = 2;
/** Source type code for a sinusoidal AC current source. */
export const EMT_SOURCE_TYPE_AC_CURRENT: u32 = 3;
/** Source type code for a constant DC current source. */
export const EMT_SOURCE_TYPE_DC_CURRENT: u32 = 4;

/** Fixed byte reservation for `WasmEmtSolver` instances allocated in linear memory. */
export const WASM_EMT_SOLVER_SIZE: u32 = 4096;
