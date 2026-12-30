// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Verifies top-level globals are shared across threads while @threadLocal globals remain per-thread.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Atomic } from "@modelscript/std/sync";

let gShared: i32 = 42;
@threadLocal let gTls: i32 = 7;

class TlsCheckState {
  observedShared: Atomic<i32>;
  observedTlsBefore: Atomic<i32>;
  observedTlsAfter: Atomic<i32>;

  constructor() {
    this.observedShared = new Atomic<i32>(0);
    this.observedTlsBefore = new Atomic<i32>(0);
    this.observedTlsAfter = new Atomic<i32>(0);
  }
}

function tlsWorker(arg: usize): void {
  unsafe {
    let st = arg as TlsCheckState;
    st.observedShared.store(gShared);
    st.observedTlsBefore.store(gTls);
    gTls = 555;
    st.observedTlsAfter.store(gTls);
  }
}

export function test_shared_vs_tls_globals(): i32 {
  arenaInit(16);
  if (gShared != 42) return 1;
  if (gTls != 7) return 2;

  gShared = 100;
  gTls = 99;

  let st = new TlsCheckState();
  let t = threadSpawn(tlsWorker, 0, st);
  if (t <= 0) return 3;
  if (threadJoin(t) != 0) return 4;

  // Worker must see the updated shared global (100), not a per-instance copy (42).
  if (st.observedShared.load() != 100) return 5;
  // Worker must see its own initialized @threadLocal (7), not main's 99.
  if (st.observedTlsBefore.load() != 7) return 6;
  // Worker's write to @threadLocal must be visible inside worker.
  if (st.observedTlsAfter.load() != 555) return 7;
  // Worker's write to @threadLocal must NOT overwrite main's copy.
  if (gTls != 99) return 8;
  return 0;
}
