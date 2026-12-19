// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: potential deadlock
class FakeLock {
  state: i32;
  constructor() { this.state = 0; }
  lock(): void { this.state = 1; }
  unlock(): void { this.state = 0; }
}

function workerA(a: FakeLock, b: FakeLock): void {
  a.lock();
  b.lock();
  b.unlock();
  a.unlock();
}

function workerB(a: FakeLock, b: FakeLock): void {
  b.lock();
  a.lock();
  a.unlock();
  b.unlock();
}

export function main(): i32 {
  let a = new FakeLock();
  let b = new FakeLock();
  workerA(a, b);
  workerB(a, b);
  return 0;
}
