// SPDX-License-Identifier: AGPL-3.0-or-later
// ARM Cortex-M NVIC (Nested Vectored Interrupt Controller) HAL.
export const NVIC_ISER0: usize = 0xE000E100 as usize;
export const NVIC_ICER0: usize = 0xE000E180 as usize;
export const NVIC_ISPR0: usize = 0xE000E200 as usize;
export const NVIC_ICPR0: usize = 0xE000E280 as usize;
export const NVIC_IPR0: usize  = 0xE000E400 as usize;

@isr_safe
export function nvicEnableIrq(irq: i32): void {
  if (irq < 0 || irq >= 240) return;
  let reg: usize = NVIC_ISER0 + (((irq >> 5) * 4) as usize);
  volatileStore<u32>(reg, (1 << (irq & 31)) as u32);
  ioBarrier();
}

@isr_safe
export function nvicDisableIrq(irq: i32): void {
  if (irq < 0 || irq >= 240) return;
  let reg: usize = NVIC_ICER0 + (((irq >> 5) * 4) as usize);
  volatileStore<u32>(reg, (1 << (irq & 31)) as u32);
  ioBarrier();
}

@isr_safe
export function nvicClearPending(irq: i32): void {
  if (irq < 0 || irq >= 240) return;
  let reg: usize = NVIC_ICPR0 + (((irq >> 5) * 4) as usize);
  volatileStore<u32>(reg, (1 << (irq & 31)) as u32);
  ioBarrier();
}

@isr_safe
export function nvicSetPriority(irq: i32, prio: u8): void {
  if (irq < 0 || irq >= 240) return;
  let reg: usize = NVIC_IPR0 + (irq as usize);
  volatileStore<u8>(reg, prio);
  ioBarrier();
}
