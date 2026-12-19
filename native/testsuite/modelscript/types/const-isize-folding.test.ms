// SPDX-License-Identifier: AGPL-3.0-or-later
// Verify module-level `const` arithmetic chains with `isize`, `usize`, `i32`,
// and cross-module imported `const` declarations fold cleanly on WASM and C23.
import { BTREE_ORDER } from "@modelscript/std/coll/btree-map";

const BASE_ISIZE: isize = 32;
const PROD_ISIZE: isize = 255 * BASE_ISIZE;
const HALF_ISIZE: isize = BASE_ISIZE / 2;

const BASE_USIZE: usize = 16;
const PROD_USIZE: usize = BASE_USIZE * 4 + 8;

const BASE_I32: i32 = 10;
const CHAIN_I32: i32 = BASE_I32 * 3 + 7;

const IMPORTED_HALF: isize = BTREE_ORDER / 2;
const IMPORTED_MAX_KEYS: isize = 2 * IMPORTED_HALF - 1;
const IMPORTED_MAX_CHILDREN: isize = 2 * IMPORTED_HALF;

export function main(): i32 {
  if (PROD_ISIZE != 8160) return 1;
  if (HALF_ISIZE != 16) return 2;
  if (PROD_USIZE != 72) return 3;
  if (CHAIN_I32 != 37) return 4;
  if (IMPORTED_HALF != 4) return 5;
  if (IMPORTED_MAX_KEYS != 7) return 6;
  if (IMPORTED_MAX_CHILDREN != 8) return 7;
  return 0;
}
