// SPDX-License-Identifier: AGPL-3.0-or-later
// Support module for enum_cross_module.test.ms (not itself a test).
export enum Kind {
  None = 0,
  Alpha = 1,
  Beta = 2,
  Gamma = 7,
}

export const KIND_BASE: i32 = 100;

export function kindCode(k: i32): i32 {
  if (k == Kind.Alpha) return 11;
  if (k == Kind.Gamma) return 77;
  return 0;
}
