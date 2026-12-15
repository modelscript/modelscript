// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 Interrupt Descriptor Table (IDT), 8259 PIC, and 8253/8254 PIT drivers.

const PIC1_CMD: i32 = 0x20;
const PIC1_DATA: i32 = 0x21;
const PIC2_CMD: i32 = 0xA0;
const PIC2_DATA: i32 = 0xA1;
const PIC_EOI: u8 = 0x20 as u8;

const ICW1_INIT: u8 = 0x11 as u8;
const ICW4_8086: u8 = 0x01 as u8;

const PIT_CH0_DATA: i32 = 0x40;
const PIT_CMD: i32 = 0x43;
const PIT_BASE_HZ: i32 = 1193182;

export function idtSetGate(idtBase: usize, vec: i32, handlerAddr: usize, typeAttr: u8): void {
  let entry: usize = idtBase + ((vec * 16) as usize);
  let addr: i64 = handlerAddr as i64;
  let offLo: i32 = (addr & (0xFFFF as i64)) as i32;
  let offMid: i32 = ((addr >> (16 as i64)) & (0xFFFF as i64)) as i32;
  let offHi: i32 = ((addr >> (32 as i64)) & (0xFFFFFFFF as i64)) as i32;

  // 16-bit offset low
  volatileStore<u8>(entry + 0, (offLo & 0xFF) as u8);
  volatileStore<u8>(entry + 1, ((offLo >> 8) & 0xFF) as u8);
  // 16-bit kernel code segment selector (0x08)
  volatileStore<u8>(entry + 2, 0x08 as u8);
  volatileStore<u8>(entry + 3, 0x00 as u8);
  // IST = 0, type & attributes (e.g. 0x8E)
  volatileStore<u8>(entry + 4, 0x00 as u8);
  volatileStore<u8>(entry + 5, typeAttr);
  // 16-bit offset middle
  volatileStore<u8>(entry + 6, (offMid & 0xFF) as u8);
  volatileStore<u8>(entry + 7, ((offMid >> 8) & 0xFF) as u8);
  // 32-bit offset high & 32-bit reserved
  volatileStore<i32>(entry + 8, offHi);
  volatileStore<i32>(entry + 12, 0);
  ioBarrier();
}

export function idtLoad(idtrBuf: usize, idtBase: usize, limitBytes: i32): void {
  volatileStore<u8>(idtrBuf + 0, (limitBytes & 0xFF) as u8);
  volatileStore<u8>(idtrBuf + 1, ((limitBytes >> 8) & 0xFF) as u8);
  volatileStore<i64>(idtrBuf + 2, idtBase as i64);
  ioBarrier();
  lidt(idtrBuf);
}

export function picRemap(offset1: i32, offset2: i32): void {
  let mask1: u8 = inb(PIC1_DATA);
  let mask2: u8 = inb(PIC2_DATA);

  outb(PIC1_CMD, ICW1_INIT);
  ioBarrier();
  outb(PIC2_CMD, ICW1_INIT);
  ioBarrier();

  outb(PIC1_DATA, (offset1 & 0xFF) as u8);
  ioBarrier();
  outb(PIC2_DATA, (offset2 & 0xFF) as u8);
  ioBarrier();

  outb(PIC1_DATA, 0x04 as u8); // Slave PIC at IRQ2
  ioBarrier();
  outb(PIC2_DATA, 0x02 as u8); // Cascade identity
  ioBarrier();

  outb(PIC1_DATA, ICW4_8086);
  ioBarrier();
  outb(PIC2_DATA, ICW4_8086);
  ioBarrier();

  outb(PIC1_DATA, mask1);
  ioBarrier();
  outb(PIC2_DATA, mask2);
  ioBarrier();
}

@isr_safe
export function picEoi(irq: i32): void {
  if (irq >= 8) {
    outb(PIC2_CMD, PIC_EOI);
  }
  outb(PIC1_CMD, PIC_EOI);
  ioBarrier();
}

export function pitInitHz(hz: i32): void {
  let rate: i32 = hz > 0 ? hz : 100;
  let divisor: i32 = PIT_BASE_HZ / rate;
  if (divisor < 1) divisor = 1;
  if (divisor > 65535) divisor = 65535;

  // Channel 0, lobyte/hibyte access, mode 3 (square wave), binary
  outb(PIT_CMD, 0x36 as u8);
  ioBarrier();
  outb(PIT_CH0_DATA, (divisor & 0xFF) as u8);
  ioBarrier();
  outb(PIT_CH0_DATA, ((divisor >> 8) & 0xFF) as u8);
  ioBarrier();
}
