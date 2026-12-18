// SPDX-License-Identifier: AGPL-3.0-or-later
// Pass S4C regression tests: contextual keywords usable as ordinary variable
// and parameter identifiers, plus `await` expression disambiguation with binary operators.

function sumContextualParams(
  rethrows: i32,
  mmio: i32,
  reg: i32,
  rw: i32,
  ro: i32,
  wo: i32,
  critical: i32,
  requires: i32,
  ensures: i32,
  own: i32,
  signal: i32,
  derived: i32,
  effect: i32,
  async: i32,
  await: i32
): i32 {
  return (
    rethrows +
    mmio +
    reg +
    rw +
    ro +
    wo +
    critical +
    requires +
    ensures +
    own +
    signal +
    derived +
    effect +
    async +
    await
  );
}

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

async function makeFut(x: i32): i32 {
  let v = await SimpleFuture { remaining: 1, __result: x + 7 };
  return v;
}

async function awaitPostfixAndParen(x: i32): i32 {
  let a = await makeFut(x);
  let b = await (makeFut(a));
  return b;
}

export function test_all_contextual_keywords_as_vars_and_params(): i32 {
  let rethrows = 1;
  let mmio = 2;
  let reg = 3;
  let rw = 4;
  let ro = 5;
  let wo = 6;
  let critical = 7;
  let requires = 8;
  let ensures = 9;
  let own = 10;
  let signal = 11;
  let derived = 12;
  let effect = 13;
  let async = 14;
  let await = 15;

  let localSum =
    rethrows +
    mmio +
    reg +
    rw +
    ro +
    wo +
    critical +
    requires +
    ensures +
    own +
    signal +
    derived +
    effect +
    async +
    await;
  if (localSum != 120) return 1;

  let paramSum = sumContextualParams(
    rethrows,
    mmio,
    reg,
    rw,
    ro,
    wo,
    critical,
    requires,
    ensures,
    own,
    signal,
    derived,
    effect,
    async,
    await
  );
  if (paramSum != 120) return 2;

  rethrows += 1;
  mmio += 1;
  reg += 1;
  rw += 1;
  ro += 1;
  wo += 1;
  critical += 1;
  requires += 1;
  ensures += 1;
  own += 1;
  signal += 1;
  derived += 1;
  effect += 1;
  async += 1;
  await += 1;
  if (
    sumContextualParams(
      rethrows,
      mmio,
      reg,
      rw,
      ro,
      wo,
      critical,
      requires,
      ensures,
      own,
      signal,
      derived,
      effect,
      async,
      await
    ) != 135
  ) {
    return 3;
  }

  return 0;
}

export function test_await_identifier_with_binary_operators(): i32 {
  let await = 10;
  if (await - 1 != 9) return 1;
  if (await * 2 != 20) return 2;
  if (await + 5 != 15) return 3;
  if ((await & 6) != 2) return 4;
  if (await ** 2 != 100) return 5;
  if (await / 2 != 5) return 6;
  return 0;
}

export function test_async_await_still_works(): i32 {
  let res = awaitPostfixAndParen(10).blockOn();
  if (res != 24) return 1;
  return 0;
}
