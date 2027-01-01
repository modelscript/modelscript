// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave C E2E test: context-synthesized `synchronized (target1, ...)` single, multi-target
// (address-sorted AB/BA deadlock freedom), duplicate-target dedup, nested, and `this` locking.
import { arenaInit } from "@modelscript/std/mem/arena";

class Account {
  balance: i32;

  constructor(initial: i32) {
    this.balance = initial;
  }

  deposit(amount: i32): i32 {
    synchronized (this) {
      this.balance += amount;
      return this.balance;
    }
  }
}

function transfer(src: Account, dst: Account, amount: i32): void {
  synchronized (src, dst) {
    src.balance -= amount;
    dst.balance += amount;
  }
}

function transferReversedOrder(src: Account, dst: Account, amount: i32): void {
  synchronized (dst, src) {
    src.balance -= amount;
    dst.balance += amount;
  }
}

function selfSync(acct: Account, delta: i32): void {
  // Duplicate lock target must be deduplicated to avoid self-deadlock.
  synchronized (acct, acct) {
    synchronized (acct) {
      acct.balance += delta;
    }
  }
}

export function test_wave_c_synchronized_modes(): i32 {
  arenaInit(16);
  let a = new Account(100);
  let b = new Account(50);

  if (a.deposit(25) != 125) return 1;
  transfer(a, b, 40);
  if (a.balance != 85 || b.balance != 90) return 2;

  transferReversedOrder(b, a, 15);
  if (a.balance != 100 || b.balance != 75) return 3;

  selfSync(a, 10);
  if (a.balance != 110) return 4;

  // Conservation invariant across all operations.
  if (a.balance + b.balance != 185) return 5;
  return 0;
}
