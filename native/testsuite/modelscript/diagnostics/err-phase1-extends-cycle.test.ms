// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: circular class inheritance
class Alpha extends Beta {
  a: i32;
}

class Beta extends Alpha {
  b: i32;
}

export function main(): i32 {
  return 0;
}
