// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=embedded
// Wave C E2E test: `synchronized` Mode 1 (IRQ save/restore) on `--target=embedded` with `@interrupt`.

let gIrqTicks: i32 = 0;
let gIrqPayload: i32 = 0;

@interrupt(irq: 8, priority: 1)
function onTimerTick(): void {
  synchronized (gIrqTicks) {
    gIrqTicks += 1;
    gIrqPayload += gIrqTicks;
  }
}

function readAndResetTicks(): i32 {
  let snap = 0;
  synchronized (gIrqTicks) {
    snap = gIrqTicks;
    gIrqTicks = 0;
  }
  return snap;
}

export function test_wave_c_synchronized_irq(): i32 {
  gIrqTicks = 0;
  gIrqPayload = 0;

  onTimerTick();
  onTimerTick();
  onTimerTick();

  // 1 + 2 + 3 = 6
  if (gIrqPayload != 6) return 1;
  let drained = readAndResetTicks();
  if (drained != 3) return 2;
  if (gIrqTicks != 0) return 3;

  // Subsequent tick restarts from 1.
  onTimerTick();
  if (gIrqTicks != 1) return 4;
  if (gIrqPayload != 7) return 5;
  return 0;
}
