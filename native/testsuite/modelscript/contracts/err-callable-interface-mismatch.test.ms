// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: function can only implement a callable interface
interface ObjIface {
  foo(): i32;
}

function badFn(): i32 implements ObjIface {
  return 1;
}

export function main(): i32 {
  return badFn();
}
