// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: postcondition 'ensure' violated
function badEnsure(): i32 {
  ensure result > 0;
  return -1;
}

export function main(): i32 {
  return badEnsure();
}
