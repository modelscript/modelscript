// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: violates '@interrupt' (isr_safe: allocates)
class Packet {
  id: i32;
  constructor(id: i32) {
    this.id = id;
  }
}

@interrupt(irq: 7)
function badIsr(): void {
  let p = new Packet(1);
  let _ = p.id;
}

export function main(): i32 {
  badIsr();
  return 0;
}
