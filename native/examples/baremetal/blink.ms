// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal zero-alloc bare-metal ModelScript program using typed MMIO registers.
// Compile with:
//   msc --target=freestanding --emit=c23 examples/baremetal/blink.ms -o blink.c

mmio GpioRegs @ 0x4002_0000 {
  reg MODER: u32 @ 0x00 rw {
    PIN5_MODE: u8[10..12];
  }
  reg ODR: u32 @ 0x14 rw {
    PIN5: bit[5];
  }
}

@no_alloc
function delay(cycles: u32): void {
  let i: u32 = 0u32;
  while (i < cycles) {
    i = i + 1u32;
  }
}

@no_alloc
export function kernel_main(): i32 {
  let gpio = GpioRegs.at(GpioRegs.defaultBase());
  // Configure pin 5 as general-purpose output (0b01).
  gpio.MODER().setPIN5_MODE(1u8);

  let step: u32 = 0u32;
  while (step < 8u32) {
    let on: u32 = step & 1u32;
    gpio.ODR().setPIN5(on);
    delay(100000u32);
    step = step + 1u32;
  }

  return 0;
}
