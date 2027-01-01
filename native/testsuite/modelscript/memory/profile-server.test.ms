// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --profile=server --explain-alloc
// expect-stderr: -> Rc (rung 4 TLS acyclic non-atomic RC) [
// expect-stderr: -> Stack [non-escaping local]
// Phase E3: `--profile=server` selects RC as the default escaping fallback for long-running servers,
// and `@profile(server)` is accepted by the effect pass while allowing allocation and blocking.
import { arenaInit } from "@modelscript/std/mem/arena";
import { rcRelease, rcStrongCount } from "@modelscript/std/mem/rc";

class Session {
  userId: i32;
  active: i32;

  constructor(userId: i32) {
    this.userId = userId;
    this.active = 1;
  }
}

let gCurrentSession: Session? = null;

function openSession(userId: i32): i32 {
  // Non-escaping local still stays on Stack with zero RC overhead
  let scratch = new Session(userId + 1000);
  let check = scratch.userId;

  // Escaping allocation defaults to Rc under `--profile=server`
  let s = new Session(userId);
  gCurrentSession = s;
  return check;
}

export function test_profile_server_defaults_to_rc(): i32 {
  arenaInit(4);
  gCurrentSession = null;

  let check = openSession(42);
  if (check != 1042) return 1;

  let s = gCurrentSession;
  if (s == null) return 2;
  if (s.userId != 42 || s.active != 1) return 3;
  if (rcStrongCount(s as usize) != 1) return 4;

  gCurrentSession = null;
  rcRelease(s as usize);
  return 0;
}
