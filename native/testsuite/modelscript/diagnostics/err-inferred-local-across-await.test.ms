// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot hold @local value across 'await'
import { Mutex, MutexGuard } from "@modelscript/std/sync/mutex";

// No `@local` annotation on `InnerGuard` or `GuardBox` — inferred transitively from `MutexGuard`.
struct InnerGuard {
  guard: MutexGuard;
  token: i32;
}

struct GuardBox {
  g: InnerGuard;
}

async function ping(): i32 {
  return 1;
}

async function badAcrossAwait(m: Mutex): i32 {
  let box = GuardBox { g: InnerGuard { guard: new MutexGuard(m), token: 7 } };
  let r = await ping();
  return r + box.g.token;
}

export function main(): i32 {
  return 0;
}
