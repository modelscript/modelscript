// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: call to low-level memory/MMIO intrinsic requires an 'unsafe' block or 'unsafe function'
export function main(): i32 {
  return load<i32>(4096 as usize);
}
