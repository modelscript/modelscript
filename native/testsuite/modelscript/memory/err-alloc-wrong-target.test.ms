// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: @alloc(Stack) is only valid on variable bindings
@alloc(Stack)
function badFnAnn(): i32 {
  return 0;
}

export function main(): i32 {
  return badFnAnn();
}
