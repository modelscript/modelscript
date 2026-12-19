// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: escapes via return
@local
struct LocalToken {
  id: i32;
}

function badReturnToken(): LocalToken {
  let t = LocalToken { id: 1 };
  return t;
}

export function main(): i32 {
  let t = badReturnToken();
  return t.id;
}
