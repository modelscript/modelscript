// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Undefined function 'noSuchFn'
export function main(): i32 {
  return noSuchFn();
}
