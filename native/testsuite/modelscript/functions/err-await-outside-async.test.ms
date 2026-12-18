// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: 'await' can only be used inside an 'async' function
struct SimpleFuture {
  remaining: i32;
  __result: i32;

  poll(): bool {
    if (this.remaining > 0) {
      this.remaining -= 1;
      return false;
    }
    return true;
  }
}

function notAsync(): i32 {
  let v = await SimpleFuture { remaining: 1, __result: 7 };
  return v;
}

export function main(): i32 {
  return notAsync();
}
