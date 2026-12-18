// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot escape @scoped
// Phase E1B: `@scoped` types (including `MutexGuard`) cannot escape their defining scope.
import { Mutex, MutexGuard } from "@modelscript/std/sync/mutex";

@scoped
struct ScopedToken {
  id: i32;
}

let gGuard: MutexGuard? = null;

function badReturnGuard(m: Mutex): MutexGuard {
  let g = new MutexGuard(m);
  return g;
}

function badStoreGuard(m: Mutex): void {
  let g = new MutexGuard(m);
  gGuard = g;
}

function badReturnToken(): ScopedToken {
  let t = ScopedToken { id: 1 };
  return t;
}

export function main(): i32 {
  let m = new Mutex();
  let g = badReturnGuard(m);
  badStoreGuard(m);
  let t = badReturnToken();
  return t.id;
}
