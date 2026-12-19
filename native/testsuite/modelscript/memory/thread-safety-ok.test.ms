// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Verifies zero-syntax thread-safety inference passes cleanly for:
// Atomic<i32>, Locked<i32>, RwLocked<i32>, SpscRing<i32>, Channel<i32>,
// plain value structs, and immutable/frozen classes.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Atomic, Channel, Locked, RwLocked, SpscRing } from "@modelscript/std/sync";

struct Vec2 {
  x: i32;
  y: i32;
}

class FrozenConfig {
  id: i32;
  limit: i32;

  constructor(id: i32, limit: i32) {
    this.id = id;
    this.limit = limit;
  }

  sum(): i32 {
    return this.id + this.limit;
  }
}

function workerAtomic(_arg: usize): void {}
function workerLocked(_arg: usize): void {}
function workerRwLocked(_arg: usize): void {}
function workerSpsc(_arg: usize): void {}
function workerChan(_arg: usize): void {}
function workerStruct(_arg: usize): void {}
function workerFrozen(_arg: usize): void {}

function checkValidSpawns(): i32 {
  let a = new Atomic<i32>(1);
  let l = new Locked<i32>(2);
  let rw = new RwLocked<i32>(3);
  let ring = new SpscRing<i32>(8);
  let ch = new Channel<i32>();
  let v = Vec2 { x: 4, y: 5 };
  let cfg = new FrozenConfig(6, 7);

  let _ = ring.tryPush(42);
  let _ = ch.send(99);

  let _t0 = threadSpawn(workerAtomic, 0, a);
  let _t1 = threadSpawn(workerLocked, 0, l);
  let _t2 = threadSpawn(workerRwLocked, 0, rw);
  let _t3 = threadSpawn(workerSpsc, 0, ring);
  let _t4 = threadSpawn(workerChan, 0, ch);
  let _t5 = threadSpawn(workerStruct, 0, v);
  let _t6 = threadSpawn(workerFrozen, 0, cfg);
  return cfg.sum() - 13;
}

export function test_thread_safety_ok(): i32 {
  arenaInit(16);
  let a = new Atomic<i32>(10);
  let l = new Locked<i32>(20);
  let rw = new RwLocked<i32>(30);
  let ring = new SpscRing<i32>(4);
  let ch = new Channel<i32>();
  let v = Vec2 { x: 4, y: 5 };
  let cfg = new FrozenConfig(6, 7);

  if (!ring.tryPush(1)) return 1;
  if (!ch.send(2)) return 2;
  if (a.load() != 10) return 3;
  if (l.get() != 20) return 4;
  if (rw.get() != 30) return 5;
  if (v.x + v.y != 9) return 6;
  if (cfg.sum() != 13) return 7;
  return 0;
}
