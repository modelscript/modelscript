// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=embedded
// Embedded bare-metal MMIO UART test: `@profile(embedded)`, `@effects(isr_safe)`, `@effects(no_alloc)`, and `@interrupt`.

mmio UartRegs @ 0x4000_1000 {
  reg CTRL: u32 @ 0x00 rw {
    EN: bit[0];
    TXEN: bit[1];
    BAUD: u16[8..24];
  }
  reg STATUS: u32 @ 0x04 ro {
    RXNE: bit[6];
    TXE: bit[7];
  }
  reg TXDATA: u8 @ 0x08 wo;
}

let gIsrIrqCount: i32 = 0;
let gLastRxBase: usize = 0;

@profile(embedded)
function uartInit(base: usize, baud: u32): void {
  let uart = UartRegs.at(base);
  uart.CTRL().write(0u32);
  uart.CTRL().setBAUD(baud);
  uart.CTRL().setTXEN(1);
  uart.CTRL().setEN(1);
}

@effects(no_alloc)
function uartCanTransmit(base: usize): bool {
  let uart = UartRegs.at(base);
  return uart.STATUS().TXE() != 0u32;
}

@effects(isr_safe)
function uartWriteByteIsrSafe(base: usize, b: u8): bool {
  if (!uartCanTransmit(base)) return false;
  let uart = UartRegs.at(base);
  uart.TXDATA().write(b);
  return true;
}

@interrupt(irq: 12, priority: 3)
function uartIrqHandler(): void {
  critical {
    gIsrIrqCount += 1;
    if (gLastRxBase != 0) {
      let uart = UartRegs.at(gLastRxBase);
      if (uart.STATUS().RXNE() != 0u32) {
        uart.TXDATA().write(0x21u8); // '!'
      }
    }
  }
}

export function test_embedded_mmio_uart(): i32 {
  let page = memory.grow(1);
  if (page < 0) return 1;
  let base = (page as usize) << 16;

  unsafe {
    let words = base as u32*;
    let bytes = base as u8*;
    words[0] = 0u32;
    words[1] = 0u32;
    words[2] = 0u32;
    words[3] = 0u32;

    if (UartRegs.defaultBase() != (0x4000_1000 as usize)) return 2;

    uartInit(base, 96u32);
    let uart = UartRegs.at(base);
    if (uart.CTRL().EN() != 1u32) return 3;
    if (uart.CTRL().TXEN() != 1u32) return 4;
    if (uart.CTRL().BAUD() != 96u32) return 5;

    // Verify exact bit layout: (96 << 8) | (1 << 1) | 1
    if (words[0] != ((96u32 << 8u32) | 3u32)) return 6;

    // STATUS.TXE == 0 blocks transmit
    if (uartWriteByteIsrSafe(base, 0x41u8)) return 7;
    if (bytes[8] != 0u8) return 8;

    // Mark STATUS.TXE == 1 and transmit 'A'
    words[1] = 1u32 << 7u32;
    if (!uartWriteByteIsrSafe(base, 0x41u8)) return 9;
    if (bytes[8] != 0x41u8) return 10;

    // Trigger @interrupt handler with RXNE == 1
    gIsrIrqCount = 0;
    gLastRxBase = base;
    words[1] = (1u32 << 6u32) | (1u32 << 7u32);
    uartIrqHandler();
    if (gIsrIrqCount != 1) return 11;
    if (bytes[8] != 0x21u8) return 12;
  }

  return 0;
}
