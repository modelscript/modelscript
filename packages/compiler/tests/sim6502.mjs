// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight NMOS 6502 emulator for verifying @modelscript/compiler 6502 binaries.
export function run6502(bin, opts = {}) {
  const org = opts.org ?? 0x0200;
  const putcAddr = opts.putcAddr ?? 0xFFF0;
  const exitAddr = opts.exitAddr ?? 0xFFF1;
  const maxSteps = opts.maxSteps ?? 2_000_000;

  const mem = new Uint8Array(65536);
  if (opts.ramFill !== undefined) mem.fill(opts.ramFill, 0, 0x0800);
  mem.set(bin, org);

  let A = 0, X = 0, Y = 0, SP = 0xFF, PC = opts.startPc ?? org;
  // Status flags: N V - B D I Z C
  let C = 0, Z = 0, I = 0, D = 0, V = 0, N = 0;

  let stdout = "";
  let exitCode = null;
  const ppuVram = opts.nesPpu ? new Uint8Array(16384) : null;
  let ppuCtrl = 0;
  let ppuAddr = 0;
  let ppuLatch = 0;
  let ppuStatusReads = 0;
  const oam = opts.nesPpu ? new Uint8Array(256) : null;
  let scrollX = 0;
  let scrollY = 0;
  let maxScrollX = 0;
  let minPlayerY = 255;
  let nmiCount = 0;
  let padShift = 0;
  let padStrobe = 0;

  const rd = (addr) => {
    const a = addr & 0xFFFF;
    if (ppuVram && a === 0x2002) {
      ppuLatch = 0;
      ppuStatusReads++;
      return (ppuStatusReads % 100 === 0) ? 0x80 : 0x00; // Realistic VBlank every 100 reads, cleared on read
    }
    if (ppuVram && a === 0x4016) {
      const bit = (padShift >> 7) & 1;
      padShift = (padShift << 1) & 0xFF;
      return bit;
    }
    return mem[a];
  };
  const wr = (addr, val) => {
    const a = addr & 0xFFFF;
    const v = val & 0xFF;
    if (a === putcAddr) {
      stdout += String.fromCharCode(v);
      return;
    }
    if (a === exitAddr) {
      exitCode = v;
      return;
    }
    if (ppuVram) {
      if (a === 0x2000) { ppuCtrl = v; return; }
      if (a === 0x2005) {
        if (ppuLatch === 0) {
          scrollX = v | ((ppuCtrl & 1) << 8);
          if (scrollX > maxScrollX) maxScrollX = scrollX;
        } else {
          scrollY = v;
        }
        ppuLatch ^= 1;
        return;
      }
      if (a === 0x2006) {
        if (ppuLatch === 0) ppuAddr = (ppuAddr & 0x00FF) | ((v & 0x3F) << 8);
        else ppuAddr = (ppuAddr & 0xFF00) | v;
        ppuLatch ^= 1;
        return;
      }
      if (a === 0x2007) {
        ppuVram[ppuAddr & 0x3FFF] = v;
        ppuAddr = (ppuAddr + ((ppuCtrl & 0x04) ? 32 : 1)) & 0x3FFF;
        return;
      }
      if (a === 0x4014) {
        const base = v << 8;
        oam.set(mem.subarray(base, base + 256));
        if (oam[0] < minPlayerY) minPlayerY = oam[0];
        nmiCount++;
        return;
      }
      if (a === 0x4016) {
        if ((v & 1) === 0 && (padStrobe & 1) === 1) {
          padShift = opts.padScript ? (opts.padScript(nmiCount) & 0xFF) : 0;
        }
        padStrobe = v & 1;
        return;
      }
    }
    mem[a] = v;
  };
  const rd16 = (addr) => rd(addr) | (rd(addr + 1) << 8);
  const push = (v) => { mem[0x0100 | SP] = v & 0xFF; SP = (SP - 1) & 0xFF; };
  const pop = () => { SP = (SP + 1) & 0xFF; return mem[0x0100 | SP]; };
  const setNZ = (v) => { const b = v & 0xFF; Z = b === 0 ? 1 : 0; N = (b & 0x80) ? 1 : 0; return b; };
  const packP = (brk = 0) => (N << 7) | (V << 6) | 0x20 | (brk << 4) | (D << 3) | (I << 2) | (Z << 1) | C;
  const unpackP = (p) => {
    N = (p >> 7) & 1; V = (p >> 6) & 1; D = (p >> 3) & 1;
    I = (p >> 2) & 1; Z = (p >> 1) & 1; C = p & 1;
  };
  const adc = (val) => {
    const sum = A + val + C;
    V = ((~(A ^ val) & (A ^ sum)) & 0x80) ? 1 : 0;
    C = sum > 0xFF ? 1 : 0;
    A = setNZ(sum);
  };
  const sbc = (val) => adc(val ^ 0xFF);
  const cmp = (reg, val) => {
    const d = reg - val;
    C = reg >= val ? 1 : 0;
    setNZ(d);
  };
  const imm = () => { const v = rd(PC); PC = (PC + 1) & 0xFFFF; return v; };
  const abs = () => { const lo = imm(); const hi = imm(); return lo | (hi << 8); };
  const zp = () => imm();
  const zpx = () => (imm() + X) & 0xFF;
  const zpy = () => (imm() + Y) & 0xFF;
  const absx = () => (abs() + X) & 0xFFFF;
  const absy = () => (abs() + Y) & 0xFFFF;
  const indx = () => { const a = (imm() + X) & 0xFF; return rd(a) | (rd((a + 1) & 0xFF) << 8); };
  const indy = () => { const a = imm(); return ((rd(a) | (rd((a + 1) & 0xFF) << 8)) + Y) & 0xFFFF; };
  const rel = (cond) => {
    const off = imm();
    if (cond) {
      const s = off < 0x80 ? off : off - 0x100;
      PC = (PC + s) & 0xFFFF;
    }
  };

  let steps = 0;
  const nmiEvery = opts.nmiEvery ?? 0;
  while (steps < maxSteps && exitCode === null) {
    if (nmiEvery > 0 && (ppuCtrl & 0x80) !== 0 && steps > 0 && (steps % nmiEvery) === 0) {
      nmiCount++;
      push(PC >> 8);
      push(PC & 0xFF);
      push(packP(0));
      I = 1;
      PC = rd16(0xFFFA);
    }
    steps++;
    const op = imm();
    switch (op) {
      case 0xEA: break; // NOP
      case 0x00: exitCode = A; break; // BRK -> treat as halt in sim
      case 0x18: C = 0; break;
      case 0x38: C = 1; break;
      case 0x58: I = 0; break;
      case 0x78: I = 1; break;
      case 0xB8: V = 0; break;
      case 0xD8: D = 0; break;
      case 0xF8: D = 1; break;
      case 0x48: push(A); break;
      case 0x68: A = setNZ(pop()); break;
      case 0x08: push(packP(1)); break;
      case 0x28: unpackP(pop()); break;
      case 0xAA: X = setNZ(A); break;
      case 0x8A: A = setNZ(X); break;
      case 0xA8: Y = setNZ(A); break;
      case 0x98: A = setNZ(Y); break;
      case 0xBA: X = setNZ(SP); break;
      case 0x9A: SP = X; break;
      case 0xE8: X = setNZ(X + 1); break;
      case 0xCA: X = setNZ(X - 1); break;
      case 0xC8: Y = setNZ(Y + 1); break;
      case 0x88: Y = setNZ(Y - 1); break;

      // LDA
      case 0xA9: A = setNZ(imm()); break;
      case 0xA5: A = setNZ(rd(zp())); break;
      case 0xB5: A = setNZ(rd(zpx())); break;
      case 0xAD: A = setNZ(rd(abs())); break;
      case 0xBD: A = setNZ(rd(absx())); break;
      case 0xB9: A = setNZ(rd(absy())); break;
      case 0xA1: A = setNZ(rd(indx())); break;
      case 0xB1: A = setNZ(rd(indy())); break;
      // LDX
      case 0xA2: X = setNZ(imm()); break;
      case 0xA6: X = setNZ(rd(zp())); break;
      case 0xAE: X = setNZ(rd(abs())); break;
      // LDY
      case 0xA0: Y = setNZ(imm()); break;
      case 0xA4: Y = setNZ(rd(zp())); break;
      case 0xAC: Y = setNZ(rd(abs())); break;
      // STA
      case 0x85: wr(zp(), A); break;
      case 0x95: wr(zpx(), A); break;
      case 0x8D: wr(abs(), A); break;
      case 0x9D: wr(absx(), A); break;
      case 0x99: wr(absy(), A); break;
      case 0x81: wr(indx(), A); break;
      case 0x91: wr(indy(), A); break;
      // STX / STY
      case 0x86: wr(zp(), X); break;
      case 0x8E: wr(abs(), X); break;
      case 0x84: wr(zp(), Y); break;
      case 0x8C: wr(abs(), Y); break;

      // ADC / SBC
      case 0x69: adc(imm()); break;
      case 0x65: adc(rd(zp())); break;
      case 0x6D: adc(rd(abs())); break;
      case 0xE9: sbc(imm()); break;
      case 0xE5: sbc(rd(zp())); break;
      case 0xED: sbc(rd(abs())); break;

      // AND / ORA / EOR
      case 0x29: A = setNZ(A & imm()); break;
      case 0x25: A = setNZ(A & rd(zp())); break;
      case 0x09: A = setNZ(A | imm()); break;
      case 0x05: A = setNZ(A | rd(zp())); break;
      case 0x49: A = setNZ(A ^ imm()); break;
      case 0x45: A = setNZ(A ^ rd(zp())); break;

      // CMP / CPX / CPY
      case 0xC9: cmp(A, imm()); break;
      case 0xC5: cmp(A, rd(zp())); break;
      case 0xE0: cmp(X, imm()); break;
      case 0xC0: cmp(Y, imm()); break;

      // INC / DEC / Shifts
      case 0xE6: { const a = zp(); wr(a, setNZ(rd(a) + 1)); break; }
      case 0xC6: { const a = zp(); wr(a, setNZ(rd(a) - 1)); break; }
      case 0xEE: { const a = abs(); wr(a, setNZ(rd(a) + 1)); break; }
      case 0xCE: { const a = abs(); wr(a, setNZ(rd(a) - 1)); break; }
      case 0x0A: C = (A >> 7) & 1; A = setNZ(A << 1); break;
      case 0x4A: C = A & 1; A = setNZ(A >> 1); break;
      case 0x2A: { const c = C; C = (A >> 7) & 1; A = setNZ((A << 1) | c); break; }
      case 0x6A: { const c = C; C = A & 1; A = setNZ((A >> 1) | (c << 7)); break; }
      case 0x06: { const a = zp(); const v = rd(a); C = (v >> 7) & 1; wr(a, setNZ(v << 1)); break; }
      case 0x46: { const a = zp(); const v = rd(a); C = v & 1; wr(a, setNZ(v >> 1)); break; }
      case 0x26: { const a = zp(); const v = rd(a); const c = C; C = (v >> 7) & 1; wr(a, setNZ((v << 1) | c)); break; }
      case 0x66: { const a = zp(); const v = rd(a); const c = C; C = v & 1; wr(a, setNZ((v >> 1) | (c << 7))); break; }

      // Branches
      case 0x10: rel(N === 0); break;
      case 0x30: rel(N === 1); break;
      case 0x50: rel(V === 0); break;
      case 0x70: rel(V === 1); break;
      case 0x90: rel(C === 0); break;
      case 0xB0: rel(C === 1); break;
      case 0xD0: rel(Z === 0); break;
      case 0xF0: rel(Z === 1); break;

      // Jumps / Calls
      case 0x4C: PC = abs(); break;
      case 0x6C: { const a = abs(); PC = rd(a) | (rd((a & 0xFF00) | ((a + 1) & 0xFF)) << 8); break; }
      case 0x20: { const target = abs(); const ret = (PC - 1) & 0xFFFF; push(ret >> 8); push(ret & 0xFF); PC = target; break; }
      case 0x60: { const lo = pop(); const hi = pop(); PC = ((lo | (hi << 8)) + 1) & 0xFFFF; break; }
      case 0x40: { unpackP(pop()); const lo = pop(); const hi = pop(); PC = lo | (hi << 8); break; }

      default:
        throw new Error(`Unsupported 6502 opcode 0x${op.toString(16)} at PC=0x${((PC - 1) & 0xFFFF).toString(16)}`);
    }
  }

  return { exitCode, stdout, steps, timedOut: exitCode === null, ppuVram, oam, scrollX, scrollY, maxScrollX, minPlayerY, nmiCount };
}
