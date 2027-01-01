// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --shared-memory
// Wave C E2E test: Post-Init Freeze pattern (`TS_FROZEN`) — data populated before the concurrent
// phase and shared read-only across worker threads without locks or manual `Send`/`Sync`.
import { arenaInit } from "@modelscript/std/mem/arena";
import { FrozenRegion } from "@modelscript/std/mem/frozen-region";
import { Vector } from "@modelscript/std/coll/vector";
import { Future } from "@modelscript/std/sync/future";
import { Isolation, WorkerPool } from "@modelscript/std/sync/worker";

struct LookupConfig {
  scale: i32;
  bias: i32;
  mask: i32;
}

export function test_wave_c_post_init_freeze(): i32 {
  arenaInit(16);

  // Populate config before spawning workers, then freeze read-only.
  let cfg = LookupConfig { scale: 3, bias: 7, mask: 0xFF };
  let frozen = FrozenRegion<LookupConfig>.fromValue(cfg);
  if (!frozen.isSealed()) return 1;

  let pool = new WorkerPool<FrozenRegion<LookupConfig>, i32>(
    (ro: FrozenRegion<LookupConfig>): i32 => {
      let c = ro.get();
      let res = (c.scale * 10 + c.bias) & c.mask;
      ro.close();
      return res;
    },
    4,
    Isolation.Auto,
  );

  let futs = new Vector<Future<i32>>(8);
  let i = 0;
  while (i < 8) {
    futs.push(pool.callAsync(frozen.cloneHandle()));
    i += 1;
  }

  let total = 0;
  let j = 0;
  while (j < 8) {
    total += futs.get(j).blockOn();
    j += 1;
  }
  pool.close();
  frozen.close();

  // Each worker returns (3 * 10 + 7) & 0xFF = 37; 8 * 37 = 296.
  if (total != 296) return 2;
  return 0;
}
