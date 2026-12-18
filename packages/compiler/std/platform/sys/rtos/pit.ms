// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86 PIT (8253/8254) timer sleep and PC speaker beep helpers.

export function pitSleepMs(ms: i32): void {
  if (ms <= 0) return;
  for (let m: i32 = 0; m < ms; m++) {
    // Mode 0, lobyte/hibyte on channel 2 (0x42 / 0x61) for 1ms (~1193 ticks at 1.193182 MHz)
    let gate: i32 = inb(0x61) as i32;
    outb(0x61, ((gate & 0xFD) | 0x01) as u8); // Gate2=1, Speaker=0
    outb(0x43, 0xB0 as u8);                  // Channel 2, lobyte/hibyte, mode 0
    outb(0x42, 0xA9 as u8);                  // 1193 & 0xFF
    outb(0x42, 0x04 as u8);                  // 1193 >> 8
    let guard: i32 = 0;
    while (((inb(0x61) as i32) & 0x20) == 0 && guard < 1000000) {
      guard += 1;
      ioBarrier();
    }
  }
}

export function pcSpeakerBeep(freqHz: i32, ms: i32): void {
  if (freqHz <= 0 || ms <= 0) return;
  let div: i32 = 1193180 / freqHz;
  if (div < 1) div = 1;
  outb(0x43, 0xB6 as u8); // Channel 2, square wave
  outb(0x42, (div & 0xFF) as u8);
  outb(0x42, ((div >> 8) & 0xFF) as u8);
  let cur: i32 = inb(0x61) as i32;
  outb(0x61, (cur | 0x03) as u8);
  pitSleepMs(ms);
  outb(0x61, (cur & 0xFC) as u8);
}
