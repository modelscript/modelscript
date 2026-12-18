// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: marked @alloc(NoRetain) retains parameter 'p'
let gSaved: usize = 0;

@alloc(NoRetain)
function lyingNoRetain(p: u8*): void {
  gSaved = p as usize;
}

export function main(): i32 {
  let x = 0 as u8*;
  lyingNoRetain(x);
  return 0;
}
