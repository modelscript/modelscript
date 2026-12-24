// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot hold @local value across 'await'

@local
struct InnerGuard {
  token: i32;
}

// No `@local` annotation on `GuardBox` — inferred transitively from field `g: InnerGuard`.
struct GuardBox {
  g: InnerGuard;
}

async function ping(): i32 {
  return 1;
}

async function badAcrossAwait(): i32 {
  let box = GuardBox { g: InnerGuard { token: 7 } };
  let r = await ping();
  return r + box.g.token;
}

export function main(): i32 {
  return 0;
}
