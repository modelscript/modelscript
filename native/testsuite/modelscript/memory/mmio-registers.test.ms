// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

mmio Uart @ 0x4000_0000 {
  reg CTRL: u32 @ 0x00 rw {
    EN: bit[0];
    MODE: u8[1..3];
    BAUD: u16[8..24];
  }
  reg STATUS: u32 @ 0x04 ro {
    TXE: bit[7];
  }
  reg DATA: u8 @ 0x08 wo;
}

mmio Timer {
  reg COUNT: u32 @ 0x00;
  reg LIMIT: u32 @ 0x04 rw {
    VAL: u16[0..16];
  }
}

export function test_mmio_uart(): i32 {
  arenaInit(4);
  if (Uart.defaultBase() != (0x4000_0000 as usize)) return 1;
  if (Uart.default().base != (0x4000_0000 as usize)) return 17;

  let buf = alloc(16);
  unsafe {
    let words = buf as u32*;
    let bytes = buf as u8*;
    words[0] = 0u32;
    words[1] = 0u32;
    words[2] = 0u32;
    words[3] = 0u32;

    let uart = Uart.at(buf);

    // Full register write & read
    uart.CTRL().write(0x1234_5678u32);
    if (uart.CTRL().read() != 0x1234_5678u32) return 2;
    if (words[0] != 0x1234_5678u32) return 3;

    // Reset and test bitfield RMW setters & getters (including untyped int literals)
    uart.CTRL().write(0u32);
    uart.CTRL().setEN(1);
    uart.CTRL().setMODE(2);
    uart.CTRL().setBAUD(1152);

    if (uart.CTRL().EN() != 1u32) return 4;
    if (uart.CTRL().MODE() != 2u32) return 5;
    if (uart.CTRL().BAUD() != 1152u32) return 6;

    // Verify exact bit layout in raw memory: (1152 << 8) | (2 << 1) | 1 = 0x0004_8005
    let expected = ((1152u32 << 8u32) | (2u32 << 1u32) | 1u32);
    if (words[0] != expected) return 7;
    if (uart.CTRL().read() != expected) return 8;

    // Verify updating one field preserves other fields and masks overflow bits
    uart.CTRL().setMODE(7u32); // 2-bit field -> masked to 3
    if (uart.CTRL().MODE() != 3u32) return 9;
    if (uart.CTRL().EN() != 1u32) return 10;
    if (uart.CTRL().BAUD() != 1152u32) return 11;

    // Read-only STATUS register + bitfield
    if (uart.STATUS().TXE() != 0u32) return 12;
    words[1] = (1u32 << 7u32);
    if (uart.STATUS().read() != 0x80u32) return 13;
    if (uart.STATUS().TXE() != 1u32) return 14;
    words[1] = 0u32;
    if (uart.STATUS().TXE() != 0u32) return 15;

    // Write-only DATA register (u8 at offset 0x08)
    uart.DATA().write(0x41u8);
    if (bytes[8] != 0x41u8) return 16;

    return 0;
  }
}

export function test_mmio_relocatable_and_contextual_idents(): i32 {
  arenaInit(4);
  let buf = alloc(16);
  unsafe {
    let words = buf as u32*;
    words[0] = 0u32;
    words[1] = 0u32;
  }

  let t = Timer.at(buf);
  t.COUNT().write(42u32);
  if (t.COUNT().read() != 42u32) return 1;
  t.LIMIT().setVAL(999u32);
  if (t.LIMIT().VAL() != 999u32) return 2;

  // Contextual keywords must NOT steal user identifiers!
  let mmio = 1;
  let reg = 2;
  let rw = 3;
  let ro = 4;
  let wo = 5;
  if (mmio + reg + rw + ro + wo != 15) return 3;
  return 0;
}
