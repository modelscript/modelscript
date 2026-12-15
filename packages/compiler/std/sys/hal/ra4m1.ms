// SPDX-License-Identifier: AGPL-3.0-or-later
// Renesas RA4M1 (Arduino Uno R4) peripheral HAL & ARM Cortex-M4 SysTick driver.
import {
  RA4M1_ADC14_BASE,
  RA4M1_ELC_BASE,
  RA4M1_GPT0_BASE,
  RA4M1_PFS_BASE,
} from "../bsp/uno_r4";

export const RA4M1_MSTPCRB: i32 = 0x40047000;
export const RA4M1_MSTPCRD: i32 = 0x40047008;
export const RA4M1_PWPR: i32 = 0x40040D03;
export const RA4M1_SCI2_BASE: i32 = 0x40070040;
export const RA4M1_IWDT_BASE: i32 = 0x40044200;
export const RA4M1_SYSTEM_PRCR: i32 = 0x4001E3FE;
export const RA4M1_SYSTEM_HOCOCR: i32 = 0x4001E036;
export const RA4M1_SYSTEM_SCKDIVCR: i32 = 0x4001E020;
export const RA4M1_RIIC0_BASE: i32 = 0x40053000;
export const RA4M1_SPI0_BASE: i32 = 0x40072000;
export const RA4M1_DMAC0_BASE: i32 = 0x40005000;
export const RA4M1_DMAST: i32 = 0x40005200;

export const SYSTICK_CSR: i32 = 0xE000E010;
export const SYSTICK_RVR: i32 = 0xE000E014;
export const SYSTICK_CVR: i32 = 0xE000E018;
export const SCB_ICSR: i32 = 0xE000ED04;

export function ra4m1UnGatePeripherals(): void {
  // Clear module-stop bits for SCI (MSTPCRB) and GPT / ELC / ADC140 (MSTPCRD)
  let mstpB: i32 = volatileLoad<i32>(RA4M1_MSTPCRB as usize);
  mstpB = mstpB & ~(0xE0400000 as i32);
  volatileStore<i32>(RA4M1_MSTPCRB as usize, mstpB);

  let mstpD: i32 = volatileLoad<i32>(RA4M1_MSTPCRD as usize);
  mstpD = mstpD & ~((1 << 5) | (1 << 6) | (1 << 14) | (1 << 16));
  volatileStore<i32>(RA4M1_MSTPCRD as usize, mstpD);
  ioBarrier();
}

export function ra4m1ConfigPinMux(port: i32, pin: i32, psel: i32, isAnalog: i32): void {
  // Unlock PFS write protection via PWPR (clear B0WI, then set PFSWE)
  volatileStore<u8>(RA4M1_PWPR as usize, 0 as u8);
  volatileStore<u8>(RA4M1_PWPR as usize, 0x40 as u8);
  ioBarrier();

  let pfsAddr: usize = ((RA4M1_PFS_BASE + (port * 0x40) + (pin * 4)) as usize);
  let pfsVal: i32 = (psel & 0x1F) << 24;
  if (isAnalog != 0) {
    pfsVal = pfsVal | (1 << 15); // ASEL = 1
  } else if (psel != 0) {
    pfsVal = pfsVal | (1 << 16); // PMR = 1 (peripheral mux)
  }
  volatileStore<i32>(pfsAddr, pfsVal);
  ioBarrier();

  // Re-lock PWPR (clear PFSWE, then set B0WI)
  volatileStore<u8>(RA4M1_PWPR as usize, 0 as u8);
  volatileStore<u8>(RA4M1_PWPR as usize, 0x80 as u8);
  ioBarrier();
}

export function ra4m1GptInitPwm(chOffset: i32, periodCounts: i32): void {
  let base: i32 = RA4M1_GPT0_BASE + chOffset;
  volatileStore<i32>((base + 0x2C) as usize, 0);            // GTCR: stop counter
  volatileStore<i32>((base + 0x48) as usize, 0);            // GTCNT: reset counter
  volatileStore<i32>((base + 0x64) as usize, periodCounts); // GTPR: PWM period
  volatileStore<i32>((base + 0x4C) as usize, 0);            // GTCCRA: 0% initial duty
  volatileStore<i32>((base + 0x34) as usize, 0x0109);       // GTIOR: enable GTIOCA output
  volatileStore<i32>((base + 0x2C) as usize, 1);            // GTCR: start saw-wave PWM
  ioBarrier();
}

export function ra4m1Adc14Init(): void {
  volatileStore<i32>((RA4M1_ADC14_BASE + 0x00) as usize, 0);      // ADCSR: stop scan
  volatileStore<i32>((RA4M1_ADC14_BASE + 0x0C) as usize, 0x0006); // ADCER: 14-bit resolution
  volatileStore<i32>((RA4M1_ADC14_BASE + 0x04) as usize, 0x0003); // ADANSA0: AN000/AN001
  ioBarrier();
}

@isr_safe
export function ra4m1Adc14ReadAmps(ch: i32): f32 {
  let chIdx: i32 = ch & 15;
  volatileStore<i32>((RA4M1_ADC14_BASE + 0x04) as usize, 1 << chIdx); // ADANSA0: select channel
  volatileStore<i32>((RA4M1_ADC14_BASE + 0x00) as usize, 0x8000);     // ADCSR: ADST=1 start
  ioBarrier();

  let spin: i32 = 0;
  while ((volatileLoad<i32>((RA4M1_ADC14_BASE + 0x00) as usize) & 0x8000) != 0 && spin < 10000) {
    spin += 1;
  }

  let wordAddr: usize = ((RA4M1_ADC14_BASE + 0x20 + ((chIdx >> 1) * 4)) as usize);
  let rawWord: i32 = volatileLoad<i32>(wordAddr);
  let raw14: i32 = ((chIdx & 1) != 0 ? (rawWord >> 16) : rawWord) & 0x3FFF;
  let volts: f32 = ((raw14 as f32) * (5.0 as f32)) / (16383.0 as f32);
  return volts / (1.65 as f32);
}

export function cortexSysTickInit(reloadTicks: i32): void {
  volatileStore<i32>(SYSTICK_CSR as usize, 0);
  volatileStore<i32>(SYSTICK_RVR as usize, reloadTicks & 0x00FFFFFF);
  volatileStore<i32>(SYSTICK_CVR as usize, 0);
  volatileStore<i32>(SYSTICK_CSR as usize, 7); // ENABLE | TICKINT | CLKSOURCE
  ioBarrier();
}

@isr_safe
export function cortexPendSvTrigger(): void {
  // Set PENDSVSET (bit 28) in SCB->ICSR (0xE000ED04)
  volatileStore<i32>(SCB_ICSR as usize, 0x10000000);
  ioBarrier();
}

export function ra4m1SciInit(baudDiv: i32): void {
  volatileStore<u8>((RA4M1_SCI2_BASE + 2) as usize, 0 as u8);                 // SCR = 0
  volatileStore<u8>((RA4M1_SCI2_BASE + 0) as usize, 0 as u8);                 // SMR = 0 (8N1)
  volatileStore<u8>((RA4M1_SCI2_BASE + 1) as usize, (baudDiv & 0xFF) as u8);  // BRR
  volatileStore<u8>((RA4M1_SCI2_BASE + 2) as usize, 0x30 as u8);              // SCR = TE | RE
  ioBarrier();
}

@isr_safe
export function ra4m1SciPutc(ch: u8): void {
  let spin: i32 = 0;
  while (((volatileLoad<u8>((RA4M1_SCI2_BASE + 4) as usize) as i32) & 0x80) == 0 && spin < 100000) {
    spin += 1;
  }
  volatileStore<u8>((RA4M1_SCI2_BASE + 3) as usize, ch);
  ioBarrier();
}

@isr_safe
export function ra4m1SciWrite(ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i++) {
    ra4m1SciPutc(volatileLoad<u8>(ptr + (i as usize)));
  }
}

export function ra4m1GptInitEncoder(chOffset: i32): void {
  let base: i32 = RA4M1_GPT0_BASE + chOffset;
  volatileStore<i32>((base + 0x2C) as usize, 0);          // GTCR: stop counter
  volatileStore<i32>((base + 0x20) as usize, 0x00006900); // GTUPSR: 4x quadrature up-count
  volatileStore<i32>((base + 0x24) as usize, 0x00009600); // GTDNSR: 4x quadrature down-count
  volatileStore<i32>((base + 0x48) as usize, 0);          // GTCNT: reset counter
  volatileStore<i32>((base + 0x2C) as usize, 1);          // GTCR: start counter
  ioBarrier();
}

@isr_safe
export function ra4m1GptReadCount(chOffset: i32): i32 {
  return volatileLoad<i32>((RA4M1_GPT0_BASE + chOffset + 0x48) as usize);
}

export function ra4m1IwdtInit(): void {
  // Initial refresh sequence starts IWDT in register-start mode
  volatileStore<u8>(RA4M1_IWDT_BASE as usize, 0x00 as u8);
  volatileStore<u8>(RA4M1_IWDT_BASE as usize, 0xFF as u8);
  ioBarrier();
}

@isr_safe
export function ra4m1IwdtRefresh(): void {
  volatileStore<u8>(RA4M1_IWDT_BASE as usize, 0x00 as u8);
  volatileStore<u8>(RA4M1_IWDT_BASE as usize, 0xFF as u8);
  ioBarrier();
}

export function ra4m1ElcLink(elsrIdx: i32, eventCode: i32): void {
  let regAddr: usize = ((RA4M1_ELC_BASE + 0x10 + (elsrIdx * 4)) as usize);
  volatileStore<i32>(regAddr, eventCode);
  ioBarrier();
}

export function ra4m1ElcEnable(): void {
  volatileStore<u8>(RA4M1_ELC_BASE as usize, 0x80 as u8); // ELCR.ELCON = 1
  ioBarrier();
}

export function cortexBuildInitialPspFrame(stackTop: usize, entryPc: usize): usize {
  let top: usize = stackTop & ~(7 as usize);
  let hw: usize = top - 32;
  store<i32>(hw + 0, 0);                            // r0
  store<i32>(hw + 4, 0);                            // r1
  store<i32>(hw + 8, 0);                            // r2
  store<i32>(hw + 12, 0);                           // r3
  store<i32>(hw + 16, 0);                           // r12
  store<i32>(hw + 20, 0);                           // lr
  store<i32>(hw + 24, (entryPc & ~(1 as usize)) as i32); // pc
  store<i32>(hw + 28, 0x01000000);                  // xPSR (Thumb bit = 1)

  let sw: usize = top - 68;
  for (let i: i32 = 0; i < 8; i++) {
    store<i32>(sw + ((i * 4) as usize), 0);         // r4..r11
  }
  store<i32>(sw + 32, 0xFFFFFFFD as i32);           // EXC_RETURN: Thread mode, PSP, basic frame
  return sw;
}

export function ra4m1ClockInit48Mhz(): void {
  // Unlock SYSTEM.PRCR (0x4001E3FE): PRKEY=0xA5, PRC0|PRC1=0x03
  volatileStore<i32>(RA4M1_SYSTEM_PRCR as usize, 0xA503);
  ioBarrier();
  // Enable HOCO (HOCOCR = 0) and configure SCKDIVCR = 0 (ICLK = HOCO = 48 MHz)
  volatileStore<u8>(RA4M1_SYSTEM_HOCOCR as usize, 0 as u8);
  volatileStore<i32>(RA4M1_SYSTEM_SCKDIVCR as usize, 0);
  ioBarrier();
  // Re-lock SYSTEM.PRCR
  volatileStore<i32>(RA4M1_SYSTEM_PRCR as usize, 0xA500);
  ioBarrier();
}

export function ra4m1I2cInit(bitRateReg: i32): void {
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x00) as usize, 0x40 as u8); // ICCR1: ICE=0, IICRST=1
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x00) as usize, 0xC0 as u8); // ICCR1: ICE=1, IICRST=1
  let brl: i32 = bitRateReg & 0x1F;
  let brh: i32 = ((bitRateReg >> 8) != 0 ? (bitRateReg >> 8) : bitRateReg) & 0x1F;
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x10) as usize, brl as u8);  // ICBRL
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x11) as usize, brh as u8);  // ICBRH
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x00) as usize, 0x80 as u8); // ICCR1: ICE=1, IICRST=0
  ioBarrier();
}

export function ra4m1I2cWriteByte(addr7: i32, data: u8): void {
  let spin: i32 = 0;
  while (((volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x01) as usize) as i32) & 0x80) != 0 && spin < 10000) {
    spin += 1; // Wait BBSY == 0
  }
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x01) as usize, 0x02 as u8); // ICCR2: ST=1
  spin = 0;
  while (((volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x09) as usize) as i32) & 0x80) == 0 && spin < 10000) {
    spin += 1; // Wait ICSR2.TDRE
  }
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x12) as usize, ((addr7 << 1) & 0xFE) as u8); // ICDRT: SLA+W
  spin = 0;
  while (((volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x09) as usize) as i32) & 0x80) == 0 && spin < 10000) {
    spin += 1; // Wait ICSR2.TDRE
  }
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x12) as usize, data);       // ICDRT: data
  spin = 0;
  while (((volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x09) as usize) as i32) & 0x40) == 0 && spin < 10000) {
    spin += 1; // Wait ICSR2.TEND
  }
  let sr2: i32 = volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x09) as usize) as i32;
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x09) as usize, (sr2 & ~0x08) as u8); // Clear STOP flag
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x01) as usize, 0x08 as u8); // ICCR2: SP=1
  spin = 0;
  while (((volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x09) as usize) as i32) & 0x08) == 0 && spin < 10000) {
    spin += 1; // Wait ICSR2.STOP
  }
  ioBarrier();
}

export function ra4m1I2cReadByte(addr7: i32): u8 {
  let spin: i32 = 0;
  while (((volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x01) as usize) as i32) & 0x80) != 0 && spin < 10000) {
    spin += 1; // Wait BBSY == 0
  }
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x01) as usize, 0x02 as u8); // ICCR2: ST=1
  spin = 0;
  while (((volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x09) as usize) as i32) & 0x80) == 0 && spin < 10000) {
    spin += 1; // Wait ICSR2.TDRE
  }
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x12) as usize, (((addr7 << 1) | 1) & 0xFF) as u8); // ICDRT: SLA+R
  spin = 0;
  while (((volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x09) as usize) as i32) & 0x20) == 0 && spin < 10000) {
    spin += 1; // Wait ICSR2.RDRF
  }
  let mr3: i32 = volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x04) as usize) as i32;
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x04) as usize, (mr3 | 0x10) as u8); // ICMR3.ACKWP = 1
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x04) as usize, (mr3 | 0x18) as u8); // ICMR3.ACKBT = 1 (NACK)
  let dummy: u8 = volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x13) as usize);
  if (dummy == (0 as u8)) {
    ioBarrier();
  }
  spin = 0;
  while (((volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x09) as usize) as i32) & 0x20) == 0 && spin < 10000) {
    spin += 1; // Wait ICSR2.RDRF
  }
  let sr2: i32 = volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x09) as usize) as i32;
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x09) as usize, (sr2 & ~0x08) as u8); // Clear STOP flag
  volatileStore<u8>((RA4M1_RIIC0_BASE + 0x01) as usize, 0x08 as u8); // ICCR2: SP=1
  let val: u8 = volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x13) as usize); // ICDRR
  spin = 0;
  while (((volatileLoad<u8>((RA4M1_RIIC0_BASE + 0x09) as usize) as i32) & 0x08) == 0 && spin < 10000) {
    spin += 1; // Wait ICSR2.STOP
  }
  ioBarrier();
  return val;
}

export function ra4m1SpiInit(brdv: i32): void {
  volatileStore<u8>((RA4M1_SPI0_BASE + 0x00) as usize, 0 as u8);            // SPCR: disable
  volatileStore<u8>((RA4M1_SPI0_BASE + 0x0A) as usize, (brdv & 0xFF) as u8); // SPBR
  volatileStore<u8>((RA4M1_SPI0_BASE + 0x0B) as usize, 0x20 as u8);         // SPDCR: SPLW=1 (32-bit SPDR)
  volatileStore<i32>((RA4M1_SPI0_BASE + 0x10) as usize, 0x0700 | ((brdv & 3) << 2)); // SPCMD0: 8-bit, BRDV
  volatileStore<u8>((RA4M1_SPI0_BASE + 0x00) as usize, 0x48 as u8);         // SPCR: SPE | MSTR
  ioBarrier();
}

export function ra4m1SpiTransfer(tx: u8): u8 {
  let spin: i32 = 0;
  while (((volatileLoad<u8>((RA4M1_SPI0_BASE + 0x03) as usize) as i32) & 0x20) == 0 && spin < 10000) {
    spin += 1; // Wait SPSR.SPTEF
  }
  volatileStore<i32>((RA4M1_SPI0_BASE + 0x04) as usize, tx as i32); // SPDR
  spin = 0;
  while (((volatileLoad<u8>((RA4M1_SPI0_BASE + 0x03) as usize) as i32) & 0x80) == 0 && spin < 10000) {
    spin += 1; // Wait SPSR.SPRF
  }
  let rx: i32 = volatileLoad<i32>((RA4M1_SPI0_BASE + 0x04) as usize);
  ioBarrier();
  return (rx & 0xFF) as u8;
}

export function ra4m1DmacConfigTransfer(src: usize, dst: usize, count: i32): void {
  volatileStore<u8>((RA4M1_DMAC0_BASE + 0x1C) as usize, 0 as u8);         // DMCNT: DTE=0
  volatileStore<i32>((RA4M1_DMAC0_BASE + 0x00) as usize, src as i32);     // DMSAR
  volatileStore<i32>((RA4M1_DMAC0_BASE + 0x04) as usize, dst as i32);     // DMDAR
  volatileStore<i32>((RA4M1_DMAC0_BASE + 0x08) as usize, count & 0xFFFF); // DMCRA
  volatileStore<i32>((RA4M1_DMAC0_BASE + 0x10) as usize, 0x2000);         // DMTMD: 32-bit normal
  volatileStore<i32>((RA4M1_DMAC0_BASE + 0x14) as usize, 0x8080);         // DMAMD: src/dst increment
  ioBarrier();
}

export function ra4m1DmacStart(): void {
  volatileStore<u8>(RA4M1_DMAST as usize, 1 as u8);                     // DMAST: DMST=1
  volatileStore<u8>((RA4M1_DMAC0_BASE + 0x1C) as usize, 1 as u8);       // DMCNT: DTE=1
  volatileStore<u8>((RA4M1_DMAC0_BASE + 0x1D) as usize, 0x11 as u8);    // DMREQ: CLRS | SWREQ
  ioBarrier();
}
