#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-dependency ELF64 ET_EXEC loader and instruction-level emulator for
// AArch64 (EM_AARCH64 = 183) and RISC-V 64 (EM_RISCV = 243) binaries emitted by
// `msc --emit=aarch64` and `msc --emit=riscv`.
//
// Usage (CLI):
//   node tools/host/emulate-multi-target.mjs <program.elf> [--max-steps=N] [--trace]
//
// Usage (Module):
//   import { emulateElf64, emulateAArch64, emulateRiscv64 } from "./emulate-multi-target.mjs";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const EM_AARCH64 = 183;
const EM_RISCV = 243;
const PT_LOAD = 1;
const PF_X = 1;
const PF_W = 2;
const PF_R = 4;
const PAGE_SIZE = 4096n;
const PAGE_MASK = PAGE_SIZE - 1n;
const DEFAULT_MAX_STEPS = 5_000_000;
const DEFAULT_STACK_SIZE = 1 * 1024 * 1024;
const U64_MASK = 0xffffffffffffffffn;
const U32_MASK = 0xffffffffn;
const I64_MIN = -(1n << 63n);
const I32_MIN = -(1n << 31n);
const I64_MAX = (1n << 63n) - 1n;
const I32_MAX = (1n << 31n) - 1n;

const f64Scratch = new Float64Array(1);
const u64Scratch = new BigUint64Array(f64Scratch.buffer);
const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

function mask64(v) {
  return v & U64_MASK;
}
function mask32(v) {
  return v & U32_MASK;
}
function s64(v) {
  return BigInt.asIntN(64, v);
}
function s32(v) {
  return BigInt.asIntN(32, v);
}
function sext(val, bits) {
  const shift = 32 - bits;
  return (val << shift) >> shift;
}
function sextBig(val, bits) {
  return BigInt.asIntN(bits, val);
}
function bitsToF64(b) {
  u64Scratch[0] = mask64(b);
  return f64Scratch[0];
}
function f64ToBits(x) {
  f64Scratch[0] = x;
  return u64Scratch[0];
}
function bitsToF32(b) {
  u32Scratch[0] = Number(mask32(b));
  return f32Scratch[0];
}
function f32ToBits(x) {
  f32Scratch[0] = x;
  return BigInt(u32Scratch[0]);
}
function hex(v, width = 8) {
  const s = (typeof v === "bigint" ? mask64(v) : v >>> 0).toString(16);
  return "0x" + s.padStart(width, "0");
}

function unimplError(arch, pc, word, steps, extra = "") {
  const msg =
    `[${arch}] Unimplemented instruction at pc=${hex(pc, 16)} insn=${hex(word, 8)} steps=${steps}` +
    (extra ? ` (${extra})` : "");
  const err = new Error(msg);
  err.arch = arch;
  err.pc = pc;
  err.insn = word;
  err.steps = steps;
  return err;
}

// ─── Sparse Paged Little-Endian Virtual Memory ───────────────────────────────
class VirtMem {
  constructor(strict = true) {
    this.pages = new Map();
    this.maxLoadEnd = 0x10000n;
    this.strict = strict;
    this.mappings = [];
    this.textRanges = [];
    this.textWrites = 0;
  }

  addMapping(start, end, flags, name = "seg") {
    const lo = mask64(start) & ~PAGE_MASK;
    const hi = (mask64(end) + PAGE_MASK) & ~PAGE_MASK;
    if (hi <= lo) return null;
    const entry = { start: lo, end: hi, flags: flags & (PF_R | PF_W | PF_X), name };
    this.mappings.push(entry);
    return entry;
  }

  _findMappingFlags(pageAddr) {
    let flags = 0;
    let matched = false;
    let name = "";
    for (let i = 0; i < this.mappings.length; i += 1) {
      const m = this.mappings[i];
      if (pageAddr >= m.start && pageAddr < m.end) {
        matched = true;
        flags |= m.flags;
        name = m.name;
      }
    }
    return { matched, flags, name };
  }

  _formatPerm(flags) {
    return `${flags & PF_R ? "R" : "-"}${flags & PF_W ? "W" : "-"}${flags & PF_X ? "X" : "-"}`;
  }

  _checkPerm(addr, size, reqFlag, accessKind) {
    if (!this.strict || size <= 0) return;
    const start = mask64(addr);
    const end = mask64(start + BigInt(size) - 1n);
    const firstPage = start & ~PAGE_MASK;
    const lastPage = end & ~PAGE_MASK;
    for (let p = firstPage; ; p = mask64(p + PAGE_SIZE)) {
      const info = this._findMappingFlags(p);
      if (!info.matched) {
        const err = new Error(`SIGSEGV: ${accessKind} of unmapped memory at ${hex(start, 16)} (size=${size})`);
        err.signal = "SIGSEGV";
        err.addr = start;
        err.access = accessKind;
        throw err;
      }
      if ((info.flags & reqFlag) === 0) {
        const err = new Error(
          `SIGSEGV: ${accessKind} permission denied at ${hex(start, 16)} ` +
            `(size=${size}, segment=${info.name}, prot=${this._formatPerm(info.flags)}, need=${this._formatPerm(reqFlag)})`,
        );
        err.signal = "SIGSEGV";
        err.addr = start;
        err.access = accessKind;
        err.flags = info.flags;
        throw err;
      }
      if (p === lastPage) break;
    }
  }

  _page(pageAddr) {
    let p = this.pages.get(pageAddr);
    if (!p) {
      p = new Uint8Array(4096);
      this.pages.set(pageAddr, p);
    }
    return p;
  }

  writeBytes(addr, src) {
    let cur = mask64(addr);
    let off = 0;
    while (off < src.length) {
      const pageAddr = cur & ~PAGE_MASK;
      const pageOff = Number(cur & PAGE_MASK);
      const chunk = Math.min(4096 - pageOff, src.length - off);
      this._page(pageAddr).set(src.subarray(off, off + chunk), pageOff);
      cur += BigInt(chunk);
      off += chunk;
    }
  }

  zeroRange(addr, len) {
    if (len <= 0n) return;
    let cur = mask64(addr);
    let rem = len;
    while (rem > 0n) {
      const pageAddr = cur & ~PAGE_MASK;
      const pageOff = Number(cur & PAGE_MASK);
      const chunk = Number(rem < BigInt(4096 - pageOff) ? rem : BigInt(4096 - pageOff));
      // Only allocate if page already exists; unseen pages are implicitly zero.
      const existing = this.pages.get(pageAddr);
      if (existing) existing.fill(0, pageOff, pageOff + chunk);
      cur += BigInt(chunk);
      rem -= BigInt(chunk);
    }
  }

  _trackWrite(addr) {
    for (let i = 0; i < this.textRanges.length; i += 1) {
      const [lo, hi] = this.textRanges[i];
      if (addr >= lo && addr < hi) {
        this.textWrites += 1;
        break;
      }
    }
  }

  _readU8Raw(addr) {
    const a = mask64(addr);
    const p = this.pages.get(a & ~PAGE_MASK);
    return p ? p[Number(a & PAGE_MASK)] : 0;
  }

  _writeU8Raw(addr, val) {
    const a = mask64(addr);
    this._trackWrite(a);
    const p = this._page(a & ~PAGE_MASK);
    p[Number(a & PAGE_MASK)] = Number(val) & 0xff;
  }

  _readU32Raw(addr) {
    const a = mask64(addr);
    const pageOff = Number(a & PAGE_MASK);
    if (pageOff <= 4092) {
      const p = this.pages.get(a & ~PAGE_MASK);
      if (!p) return 0;
      return (p[pageOff] | (p[pageOff + 1] << 8) | (p[pageOff + 2] << 16) | (p[pageOff + 3] << 24)) >>> 0;
    }
    return (
      (this._readU8Raw(a) |
        (this._readU8Raw(a + 1n) << 8) |
        (this._readU8Raw(a + 2n) << 16) |
        (this._readU8Raw(a + 3n) << 24)) >>>
      0
    );
  }

  fetchU32(addr) {
    const a = mask64(addr);
    this._checkPerm(a, 4, PF_X, "exec");
    return this._readU32Raw(a);
  }

  readU8(addr) {
    const a = mask64(addr);
    this._checkPerm(a, 1, PF_R, "read");
    return this._readU8Raw(a);
  }

  writeU8(addr, val) {
    const a = mask64(addr);
    this._checkPerm(a, 1, PF_W, "write");
    this._writeU8Raw(a, val);
  }

  readU16(addr) {
    const a = mask64(addr);
    this._checkPerm(a, 2, PF_R, "read");
    const pageOff = Number(a & PAGE_MASK);
    if (pageOff <= 4094) {
      const p = this.pages.get(a & ~PAGE_MASK);
      if (!p) return 0;
      return p[pageOff] | (p[pageOff + 1] << 8);
    }
    return this._readU8Raw(a) | (this._readU8Raw(a + 1n) << 8);
  }

  writeU16(addr, val) {
    const a = mask64(addr);
    this._checkPerm(a, 2, PF_W, "write");
    const v = Number(val) & 0xffff;
    const pageOff = Number(a & PAGE_MASK);
    if (pageOff <= 4094) {
      this._trackWrite(a);
      const p = this._page(a & ~PAGE_MASK);
      p[pageOff] = v & 0xff;
      p[pageOff + 1] = (v >>> 8) & 0xff;
      return;
    }
    this._writeU8Raw(a, v & 0xff);
    this._writeU8Raw(a + 1n, (v >>> 8) & 0xff);
  }

  readU32(addr) {
    const a = mask64(addr);
    this._checkPerm(a, 4, PF_R, "read");
    return this._readU32Raw(a);
  }

  writeU32(addr, val) {
    const a = mask64(addr);
    this._checkPerm(a, 4, PF_W, "write");
    const v = Number(typeof val === "bigint" ? val & U32_MASK : val) >>> 0;
    const pageOff = Number(a & PAGE_MASK);
    if (pageOff <= 4092) {
      this._trackWrite(a);
      const p = this._page(a & ~PAGE_MASK);
      p[pageOff] = v & 0xff;
      p[pageOff + 1] = (v >>> 8) & 0xff;
      p[pageOff + 2] = (v >>> 16) & 0xff;
      p[pageOff + 3] = (v >>> 24) & 0xff;
      return;
    }
    this._writeU8Raw(a, v & 0xff);
    this._writeU8Raw(a + 1n, (v >>> 8) & 0xff);
    this._writeU8Raw(a + 2n, (v >>> 16) & 0xff);
    this._writeU8Raw(a + 3n, (v >>> 24) & 0xff);
  }

  readU64(addr) {
    const a = mask64(addr);
    this._checkPerm(a, 8, PF_R, "read");
    const lo = BigInt(this._readU32Raw(a));
    const hi = BigInt(this._readU32Raw(a + 4n));
    return lo | (hi << 32n);
  }

  writeU64(addr, val) {
    const a = mask64(addr);
    this._checkPerm(a, 8, PF_W, "write");
    const v = mask64(val);
    this.writeU32(a, Number(v & U32_MASK));
    this.writeU32(a + 4n, Number((v >> 32n) & U32_MASK));
  }

  readBytes(addr, len) {
    const a = mask64(addr);
    if (len > 0) this._checkPerm(a, len, PF_R, "read");
    const out = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) {
      out[i] = this._readU8Raw(a + BigInt(i));
    }
    return out;
  }
}

// ─── ELF64 Loader ────────────────────────────────────────────────────────────
function loadElf64(buf, options = {}) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 64) throw new Error(`ELF64 too short (${buf.length} bytes)`);
  if (buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
    throw new Error("Bad ELF magic");
  }
  if (buf[4] !== 2) throw new Error(`Expected ELF64 (class 2), got ${buf[4]}`);
  if (buf[5] !== 1) throw new Error(`Expected ELFDATA2LSB (1), got ${buf[5]}`);

  const eType = buf.readUInt16LE(16);
  const eMachine = buf.readUInt16LE(18);
  const eEntry = buf.readBigUInt64LE(24);
  const ePhOff = Number(buf.readBigUInt64LE(32));
  const ePhEntSize = buf.readUInt16LE(54);
  const ePhNum = buf.readUInt16LE(56);
  if (eType !== 2) throw new Error(`Expected ET_EXEC (2), got ${eType}`);

  const mem = new VirtMem(options.strict !== false);
  let maxEnd = 0x10000n;
  for (let i = 0; i < ePhNum; i += 1) {
    const off = ePhOff + i * ePhEntSize;
    if (off + 56 > buf.length) throw new Error(`Program header ${i} past EOF`);
    const pType = buf.readUInt32LE(off);
    if (pType !== PT_LOAD) continue;
    const pFlags = buf.readUInt32LE(off + 4);
    const pOffset = Number(buf.readBigUInt64LE(off + 8));
    const pVaddr = buf.readBigUInt64LE(off + 16);
    const pFileSz = Number(buf.readBigUInt64LE(off + 32));
    const pMemSz = buf.readBigUInt64LE(off + 40);
    if (pFileSz > 0 && pOffset + pFileSz > buf.length) {
      throw new Error(`PT_LOAD[${i}] file range [${pOffset}, ${pOffset + pFileSz}) past EOF (${buf.length})`);
    }
    if (pFileSz > 0) {
      mem.writeBytes(pVaddr, buf.subarray(pOffset, pOffset + pFileSz));
    }
    if (pMemSz > BigInt(pFileSz)) {
      mem.zeroRange(pVaddr + BigInt(pFileSz), pMemSz - BigInt(pFileSz));
    }
    const segEnd = pVaddr + pMemSz;
    if (segEnd > maxEnd) maxEnd = segEnd;
    const segFlags = pFlags & (PF_R | PF_W | PF_X);
    const segName =
      segFlags & PF_X ? `PT_LOAD[${i}](text)` : segFlags & PF_W ? `PT_LOAD[${i}](data)` : `PT_LOAD[${i}](rodata)`;
    mem.addMapping(pVaddr, segEnd, segFlags, segName);
    if ((pFlags & PF_W) === 0) {
      mem.textRanges.push([pVaddr, segEnd]);
    }
  }
  mem.maxLoadEnd = (maxEnd + PAGE_MASK) & ~PAGE_MASK;
  return { eMachine, eEntry, mem };
}

function makeSyscallState(mem) {
  return {
    brk: mem.maxLoadEnd,
    brkMapping: null,
    mmapNext: 0x10000000n,
    stdout: [],
    stderr: [],
  };
}

function handleLinuxSyscall(sys, mem, num, a0, a1, a2) {
  const nr = Number(num);
  if (nr === 93 || nr === 94) {
    // exit / exit_group
    return { exited: true, exitCode: Number(a0 & 0xffn), rawExitCode: Number(s32(a0)) };
  }
  if (nr === 64) {
    // write(fd, buf, count)
    const fd = Number(a0);
    const count = Number(a2);
    if (count > 0 && (fd === 1 || fd === 2)) {
      const data = mem.readBytes(a1, count);
      if (fd === 1) sys.stdout.push(data);
      else sys.stderr.push(data);
    }
    return { exited: false, ret: BigInt(count) };
  }
  if (nr === 214) {
    // brk(addr)
    if (a0 !== 0n && a0 >= mem.maxLoadEnd) {
      sys.brk = a0;
      const brkEnd = (a0 + PAGE_MASK) & ~PAGE_MASK;
      if (sys.brkMapping) {
        sys.brkMapping.end = brkEnd;
      } else {
        sys.brkMapping = mem.addMapping(mem.maxLoadEnd, brkEnd, PF_R | PF_W, "brk");
      }
    }
    return { exited: false, ret: sys.brk };
  }
  if (nr === 222) {
    // mmap(addr, len, prot, flags, fd, offset) — anonymous bump allocator
    const len = (a1 + PAGE_MASK) & ~PAGE_MASK;
    const mapLen = len > 0n ? len : PAGE_SIZE;
    const base = a0 !== 0n && a0 >= sys.mmapNext ? (a0 + PAGE_MASK) & ~PAGE_MASK : sys.mmapNext;
    sys.mmapNext = base + mapLen;
    // Translate Linux PROT_READ(1)/PROT_WRITE(2)/PROT_EXEC(4) -> ELF PF_R(4)/PF_W(2)/PF_X(1)
    const prot = Number(a2);
    const pf = (prot & 1 ? PF_R : 0) | (prot & 2 ? PF_W : 0) | (prot & 4 ? PF_X : 0);
    mem.addMapping(base, base + mapLen, pf, "mmap");
    return { exited: false, ret: base };
  }
  // Unhandled benign syscall (e.g. mprotect=226, munmap=215) returns 0
  if (nr === 215 || nr === 226) {
    return { exited: false, ret: 0n };
  }
  return { exited: false, ret: mask64(-38n) }; // -ENOSYS
}

// ─── AArch64 Bitmask Immediate Decoder ───────────────────────────────────────
function decodeA64Bitmask(N, imms, immr, sf) {
  const regSize = sf ? 64 : 32;
  const comb = (N << 6) | (~imms & 0x3f);
  if (comb === 0) return null;
  let len = 6;
  while (len > 0 && ((comb >>> len) & 1) === 0) len -= 1;
  if (len < 1) return null;
  const levels = (1 << len) - 1;
  const S = imms & levels;
  const R = immr & levels;
  if (S === levels) return null;
  const esize = 1 << len;
  const welem = (1n << BigInt(S + 1)) - 1n;
  const eMask = (1n << BigInt(esize)) - 1n;
  const r = BigInt(R % esize);
  const rotated = r === 0n ? welem : ((welem >> r) | (welem << (BigInt(esize) - r))) & eMask;
  let out = 0n;
  for (let i = 0; i < regSize; i += esize) {
    out |= rotated << BigInt(i);
  }
  return sf ? mask64(out) : mask32(out);
}

// ─── AArch64 (A64) Emulator ──────────────────────────────────────────────────
export function emulateAArch64(elfBufOrLoaded, options = {}) {
  const loaded = elfBufOrLoaded.mem ? elfBufOrLoaded : loadElf64(elfBufOrLoaded, options);
  const { eMachine, eEntry, mem } = loaded;
  if (eMachine !== EM_AARCH64) {
    throw new Error(`Expected EM_AARCH64 (${EM_AARCH64}), got ${eMachine}`);
  }
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const stackSize = BigInt(options.stackSize ?? DEFAULT_STACK_SIZE);
  const trace = Boolean(options.trace);

  const x = new BigUint64Array(32); // x[0..30]; x[31] unused (use sp / zero)
  let sp = 0x7fff00000000n;
  const v = new BigUint64Array(32); // low 64 bits of v0..v31 (scalar FP)
  let pc = eEntry;
  // NZCV flags
  let flagN = 0;
  let flagZ = 0;
  let flagC = 0;
  let flagV = 0;

  const sys = makeSyscallState(mem);

  // Map writable stack region [sp - stackSize, sp) (non-executable)
  mem.addMapping(sp - stackSize, sp, PF_R | PF_W, "stack");

  const getX = (r) => (r === 31 ? 0n : x[r]);
  const setX = (r, val) => {
    if (r !== 31) x[r] = mask64(val);
  };
  const getW = (r) => (r === 31 ? 0n : x[r] & U32_MASK);
  const setW = (r, val) => {
    if (r !== 31) x[r] = val & U32_MASK;
  };
  const getXSp = (r) => (r === 31 ? sp : x[r]);
  const setXSp = (r, val) => {
    if (r === 31) sp = mask64(val);
    else x[r] = mask64(val);
  };
  const setWSp = (r, val) => {
    if (r === 31) sp = val & U32_MASK;
    else x[r] = val & U32_MASK;
  };
  const getR = (r, sf) => (sf ? getX(r) : getW(r));
  const setR = (r, val, sf) => (sf ? setX(r, val) : setW(r, val));
  const getRSp = (r, sf) => (r === 31 ? (sf ? sp : sp & U32_MASK) : getR(r, sf));

  const setAddFlags = (a, b, sf) => {
    const bits = sf ? 64 : 32;
    const mask = sf ? U64_MASK : U32_MASK;
    const ua = a & mask;
    const ub = b & mask;
    const res = (ua + ub) & mask;
    const sign = 1n << BigInt(bits - 1);
    flagN = (res & sign) !== 0n ? 1 : 0;
    flagZ = res === 0n ? 1 : 0;
    flagC = ua + ub > mask ? 1 : 0;
    flagV = (~(ua ^ ub) & (ua ^ res) & sign) !== 0n ? 1 : 0;
    return res;
  };

  const setSubFlags = (a, b, sf) => {
    const bits = sf ? 64 : 32;
    const mask = sf ? U64_MASK : U32_MASK;
    const ua = a & mask;
    const ub = b & mask;
    const res = (ua - ub) & mask;
    const sign = 1n << BigInt(bits - 1);
    flagN = (res & sign) !== 0n ? 1 : 0;
    flagZ = res === 0n ? 1 : 0;
    flagC = ua >= ub ? 1 : 0;
    flagV = ((ua ^ ub) & (ua ^ res) & sign) !== 0n ? 1 : 0;
    return res;
  };

  const setLogicFlags = (res, sf) => {
    const bits = sf ? 64 : 32;
    const mask = sf ? U64_MASK : U32_MASK;
    const r = res & mask;
    flagN = (r & (1n << BigInt(bits - 1))) !== 0n ? 1 : 0;
    flagZ = r === 0n ? 1 : 0;
    flagC = 0;
    flagV = 0;
    return r;
  };

  const condHolds = (cond) => {
    switch (cond & 0xf) {
      case 0:
        return flagZ === 1; // EQ
      case 1:
        return flagZ === 0; // NE
      case 2:
        return flagC === 1; // CS/HS
      case 3:
        return flagC === 0; // CC/LO
      case 4:
        return flagN === 1; // MI
      case 5:
        return flagN === 0; // PL
      case 6:
        return flagV === 1; // VS
      case 7:
        return flagV === 0; // VC
      case 8:
        return flagC === 1 && flagZ === 0; // HI
      case 9:
        return !(flagC === 1 && flagZ === 0); // LS
      case 10:
        return flagN === flagV; // GE
      case 11:
        return flagN !== flagV; // LT
      case 12:
        return flagZ === 0 && flagN === flagV; // GT
      case 13:
        return !(flagZ === 0 && flagN === flagV); // LE
      case 14:
        return true; // AL
      case 15:
        return true; // NV
      default:
        return false;
    }
  };

  const setFpCmpFlags = (a, b) => {
    if (Number.isNaN(a) || Number.isNaN(b)) {
      flagN = 0;
      flagZ = 0;
      flagC = 1;
      flagV = 1;
    } else if (a === b) {
      flagN = 0;
      flagZ = 1;
      flagC = 1;
      flagV = 0;
    } else if (a < b) {
      flagN = 1;
      flagZ = 0;
      flagC = 0;
      flagV = 0;
    } else {
      flagN = 0;
      flagZ = 0;
      flagC = 1;
      flagV = 0;
    }
  };

  let steps = 0;
  while (steps < maxSteps) {
    const word = mem.fetchU32(pc);
    if (trace) {
      console.error(`[A64 #${steps}] pc=${hex(pc, 12)} insn=${hex(word, 8)} x0=${hex(x[0], 16)} sp=${hex(sp, 12)}`);
    }
    steps += 1;
    let nextPc = pc + 4n;

    // NOP / hints / barriers
    if (word === 0xd503201f || (word & 0xfffff01f) >>> 0 === 0xd503301f) {
      pc = nextPc;
      continue;
    }

    // SVC #imm
    if ((word & 0xffe0001f) >>> 0 === 0xd4000001) {
      const res = handleLinuxSyscall(sys, mem, x[8], x[0], x[1], x[2]);
      if (res.exited) {
        return {
          arch: "aarch64",
          entry: eEntry,
          steps,
          exitCode: res.exitCode,
          rawExitCode: res.rawExitCode,
          stdout: Buffer.concat(sys.stdout).toString("utf8"),
          stderr: Buffer.concat(sys.stderr).toString("utf8"),
          textWrites: mem.textWrites,
        };
      }
      x[0] = mask64(res.ret);
      pc = nextPc;
      continue;
    }

    // BRK #imm
    if ((word & 0xffe0001f) >>> 0 === 0xd4200000) {
      const imm = (word >>> 5) & 0xffff;
      throw unimplError("aarch64", pc, word, steps, `BRK #${imm} trap`);
    }

    // Unconditional branch (imm): B / BL
    if ((word & 0x7c000000) >>> 0 === 0x14000000) {
      const isLink = word >>> 31 === 1;
      const imm26 = sext(word & 0x03ffffff, 26);
      if (isLink) x[30] = nextPc;
      pc = mask64(pc + BigInt(imm26) * 4n);
      continue;
    }

    // Unconditional branch (reg): BR / BLR / RET
    if ((word & 0xfe1ffc1f) >>> 0 === 0xd61f0000) {
      const opc = (word >>> 21) & 3;
      const rn = (word >>> 5) & 31;
      const target = getX(rn);
      if (opc === 1) x[30] = nextPc; // BLR
      if (opc <= 2) {
        pc = target;
        continue;
      }
      throw unimplError("aarch64", pc, word, steps, `branch reg opc=${opc}`);
    }

    // Conditional branch: B.cond
    if ((word & 0xff000010) >>> 0 === 0x54000000) {
      const imm19 = sext((word >>> 5) & 0x7ffff, 19);
      const cond = word & 0xf;
      if (condHolds(cond)) nextPc = mask64(pc + BigInt(imm19) * 4n);
      pc = nextPc;
      continue;
    }

    // CBZ / CBNZ
    if ((word & 0x7e000000) === 0x34000000) {
      const sf = (word >>> 31) & 1;
      const op = (word >>> 24) & 1; // 0=CBZ, 1=CBNZ
      const imm19 = sext((word >>> 5) & 0x7ffff, 19);
      const rt = word & 31;
      const val = getR(rt, sf);
      const taken = op ? val !== 0n : val === 0n;
      if (taken) nextPc = mask64(pc + BigInt(imm19) * 4n);
      pc = nextPc;
      continue;
    }

    // TBZ / TBNZ
    if ((word & 0x7e000000) === 0x36000000) {
      const b5 = (word >>> 31) & 1;
      const op = (word >>> 24) & 1;
      const b40 = (word >>> 19) & 0x1f;
      const bit = BigInt((b5 << 5) | b40);
      const imm14 = sext((word >>> 5) & 0x3fff, 14);
      const rt = word & 31;
      const set = ((getX(rt) >> bit) & 1n) === 1n;
      if (op ? set : !set) nextPc = mask64(pc + BigInt(imm14) * 4n);
      pc = nextPc;
      continue;
    }

    // PC-rel addressing: ADR / ADRP
    if ((word & 0x1f000000) === 0x10000000) {
      const op = (word >>> 31) & 1;
      const immlo = (word >>> 29) & 3;
      const immhi = (word >>> 5) & 0x7ffff;
      const imm21 = BigInt(sext((immhi << 2) | immlo, 21));
      const rd = word & 31;
      setX(rd, op ? (pc & ~0xfffn) + (imm21 << 12n) : pc + imm21);
      pc = nextPc;
      continue;
    }

    // Move wide: MOVN / MOVZ / MOVK
    if ((word & 0x1f800000) === 0x12800000) {
      const sf = (word >>> 31) & 1;
      const opc = (word >>> 29) & 3;
      const hw = (word >>> 21) & 3;
      const imm16 = BigInt((word >>> 5) & 0xffff);
      const rd = word & 31;
      const sh = BigInt(hw * 16);
      if (opc === 0) setR(rd, ~(imm16 << sh), sf);
      else if (opc === 2) setR(rd, imm16 << sh, sf);
      else if (opc === 3) {
        const cur = getR(rd, sf);
        setR(rd, (cur & ~(0xffffn << sh)) | (imm16 << sh), sf);
      } else {
        throw unimplError("aarch64", pc, word, steps, `mov wide opc=${opc}`);
      }
      pc = nextPc;
      continue;
    }

    // Add/Sub immediate
    if ((word & 0x1f000000) === 0x11000000) {
      const sf = (word >>> 31) & 1;
      const op = (word >>> 30) & 1;
      const S = (word >>> 29) & 1;
      const sh = (word >>> 22) & 1;
      const imm12 = BigInt((word >>> 10) & 0xfff) << (sh ? 12n : 0n);
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      const a = getRSp(rn, sf);
      const res = S ? (op ? setSubFlags(a, imm12, sf) : setAddFlags(a, imm12, sf)) : op ? a - imm12 : a + imm12;
      if (S) setR(rd, res, sf);
      else if (sf) setXSp(rd, res);
      else setWSp(rd, res);
      pc = nextPc;
      continue;
    }

    // Logical immediate
    if ((word & 0x1f800000) === 0x12000000) {
      const sf = (word >>> 31) & 1;
      const opc = (word >>> 29) & 3;
      const N = (word >>> 22) & 1;
      const immr = (word >>> 16) & 0x3f;
      const imms = (word >>> 10) & 0x3f;
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      const imm = decodeA64Bitmask(N, imms, immr, sf);
      if (imm === null) throw unimplError("aarch64", pc, word, steps, "invalid bitmask imm");
      const a = getR(rn, sf);
      if (opc === 0) setR(rd, a & imm, sf);
      else if (opc === 1) setR(rd, a | imm, sf);
      else if (opc === 2) setR(rd, a ^ imm, sf);
      else setR(rd, setLogicFlags(a & imm, sf), sf);
      pc = nextPc;
      continue;
    }

    // Bitfield: SBFM / BFM / UBFM
    if ((word & 0x1f800000) === 0x13000000) {
      const sf = (word >>> 31) & 1;
      const opc = (word >>> 29) & 3;
      const immr = (word >>> 16) & 0x3f;
      const imms = (word >>> 10) & 0x3f;
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      const regSize = sf ? 64 : 32;
      const mask = sf ? U64_MASK : U32_MASK;
      const src = getR(rn, sf);
      const dst = opc === 1 ? getR(rd, sf) : 0n;
      let res;
      if (imms >= immr) {
        const width = imms - immr + 1;
        const field = (src >> BigInt(immr)) & ((1n << BigInt(width)) - 1n);
        if (opc === 0) {
          // SBFM: sign-extend extracted field
          res = sextBig(field, width) & mask;
        } else if (opc === 2) {
          // UBFM: zero-extend extracted field
          res = field;
        } else if (opc === 1) {
          // BFM
          const wmask = (1n << BigInt(width)) - 1n;
          res = (dst & ~wmask) | field;
        } else {
          throw unimplError("aarch64", pc, word, steps, `bitfield opc=${opc}`);
        }
      } else {
        // Insert into high position: lsl = regSize - immr, width = imms + 1
        const lsl = regSize - immr;
        const width = imms + 1;
        const field = src & ((1n << BigInt(width)) - 1n);
        const shifted = (field << BigInt(lsl)) & mask;
        if (opc === 0) {
          res = (sextBig(field, width) << BigInt(lsl)) & mask;
        } else if (opc === 2) {
          res = shifted;
        } else if (opc === 1) {
          const wmask = (((1n << BigInt(width)) - 1n) << BigInt(lsl)) & mask;
          res = (dst & ~wmask) | shifted;
        } else {
          throw unimplError("aarch64", pc, word, steps, `bitfield opc=${opc}`);
        }
      }
      setR(rd, res, sf);
      pc = nextPc;
      continue;
    }

    // Add/Sub shifted register
    if ((word & 0x1f200000) === 0x0b000000) {
      const sf = (word >>> 31) & 1;
      const op = (word >>> 30) & 1;
      const S = (word >>> 29) & 1;
      const shiftType = (word >>> 22) & 3;
      const rm = (word >>> 16) & 31;
      const imm6 = BigInt((word >>> 10) & 0x3f);
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      const mask = sf ? U64_MASK : U32_MASK;
      let m = getR(rm, sf);
      if (imm6 !== 0n) {
        if (shiftType === 0) m = (m << imm6) & mask;
        else if (shiftType === 1) m = m >> imm6;
        else if (shiftType === 2) m = (sextBig(m, sf ? 64 : 32) >> imm6) & mask;
        else throw unimplError("aarch64", pc, word, steps, `add/sub shiftType=${shiftType}`);
      }
      const a = getR(rn, sf);
      const res = S ? (op ? setSubFlags(a, m, sf) : setAddFlags(a, m, sf)) : op ? a - m : a + m;
      setR(rd, res, sf);
      pc = nextPc;
      continue;
    }

    // Logical shifted register
    if ((word & 0x1f000000) === 0x0a000000) {
      const sf = (word >>> 31) & 1;
      const opc = (word >>> 29) & 3;
      const shiftType = (word >>> 22) & 3;
      const N = (word >>> 21) & 1;
      const rm = (word >>> 16) & 31;
      const imm6 = BigInt((word >>> 10) & 0x3f);
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      const bits = sf ? 64 : 32;
      const mask = sf ? U64_MASK : U32_MASK;
      let m = getR(rm, sf);
      if (imm6 !== 0n) {
        if (shiftType === 0) m = (m << imm6) & mask;
        else if (shiftType === 1) m = m >> imm6;
        else if (shiftType === 2) m = (sextBig(m, bits) >> imm6) & mask;
        else m = ((m >> imm6) | (m << (BigInt(bits) - imm6))) & mask;
      }
      if (N) m = ~m & mask;
      const a = getR(rn, sf);
      let res;
      if (opc === 0) res = a & m;
      else if (opc === 1) res = a | m;
      else if (opc === 2) res = a ^ m;
      else res = setLogicFlags(a & m, sf);
      setR(rd, res, sf);
      pc = nextPc;
      continue;
    }

    // Data-processing (2 source): UDIV/SDIV/LSLV/LSRV/ASRV/RORV
    if ((word & 0x1fe00000) === 0x1ac00000) {
      const sf = (word >>> 31) & 1;
      const rm = (word >>> 16) & 31;
      const opcode = (word >>> 10) & 0x3f;
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      const bits = sf ? 64 : 32;
      const mask = sf ? U64_MASK : U32_MASK;
      const n = getR(rn, sf);
      const m = getR(rm, sf);
      let res;
      if (opcode === 2) {
        // UDIV
        res = m === 0n ? 0n : n / m;
      } else if (opcode === 3) {
        // SDIV
        const sn = sextBig(n, bits);
        const sm = sextBig(m, bits);
        if (sm === 0n) res = 0n;
        else if (sm === -1n && sn === (sf ? I64_MIN : I32_MIN)) res = sn & mask;
        else res = (sn / sm) & mask;
      } else if (opcode === 8) {
        res = (n << (m & BigInt(bits - 1))) & mask;
      } else if (opcode === 9) {
        res = n >> (m & BigInt(bits - 1));
      } else if (opcode === 10) {
        res = (sextBig(n, bits) >> (m & BigInt(bits - 1))) & mask;
      } else if (opcode === 11) {
        const sh = m & BigInt(bits - 1);
        res = sh === 0n ? n : ((n >> sh) | (n << (BigInt(bits) - sh))) & mask;
      } else {
        throw unimplError("aarch64", pc, word, steps, `dp2 opcode=${opcode}`);
      }
      setR(rd, res, sf);
      pc = nextPc;
      continue;
    }

    // Data-processing (1 source): RBIT / CLZ / REV
    if ((word & 0x5fe00000) === 0x5ac00000) {
      const sf = (word >>> 31) & 1;
      const opcode = (word >>> 10) & 0x3f;
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      const bits = sf ? 64 : 32;
      const n = getR(rn, sf);
      let res = 0n;
      if (opcode === 0) {
        // RBIT
        for (let i = 0; i < bits; i += 1) {
          if ((n >> BigInt(i)) & 1n) res |= 1n << BigInt(bits - 1 - i);
        }
      } else if (opcode === 4) {
        // CLZ
        let c = 0;
        for (let i = bits - 1; i >= 0; i -= 1) {
          if ((n >> BigInt(i)) & 1n) break;
          c += 1;
        }
        res = BigInt(c);
      } else {
        throw unimplError("aarch64", pc, word, steps, `dp1 opcode=${opcode}`);
      }
      setR(rd, res, sf);
      pc = nextPc;
      continue;
    }

    // Data-processing (3 source): MADD / MSUB / MUL
    if ((word & 0x1f000000) === 0x1b000000) {
      const sf = (word >>> 31) & 1;
      const op54 = (word >>> 29) & 3;
      const op31 = (word >>> 21) & 7;
      const rm = (word >>> 16) & 31;
      const o0 = (word >>> 15) & 1;
      const ra = (word >>> 10) & 31;
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      if (op54 === 0 && op31 === 0) {
        const prod = getR(rn, sf) * getR(rm, sf);
        const a = getR(ra, sf);
        setR(rd, o0 ? a - prod : a + prod, sf);
        pc = nextPc;
        continue;
      }
      throw unimplError("aarch64", pc, word, steps, `dp3 op54=${op54} op31=${op31}`);
    }

    // Conditional select: CSEL / CSINC / CSINV / CSNEG (incl. CSET)
    if ((word & 0x1fe00000) === 0x1a800000) {
      const sf = (word >>> 31) & 1;
      const op = (word >>> 30) & 1;
      const rm = (word >>> 16) & 31;
      const cond = (word >>> 12) & 0xf;
      const op2 = (word >>> 10) & 3;
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      let res;
      if (condHolds(cond)) {
        res = getR(rn, sf);
      } else {
        const m = getR(rm, sf);
        if (op === 0 && op2 === 0) res = m;
        else if (op === 0 && op2 === 1) res = m + 1n;
        else if (op === 1 && op2 === 0) res = ~m;
        else res = -m;
      }
      setR(rd, res, sf);
      pc = nextPc;
      continue;
    }

    // Conditional compare: CCMP / CCMN
    if ((word & 0x1fe00400) === 0x1a400000) {
      const sf = (word >>> 31) & 1;
      const op = (word >>> 30) & 1;
      const isImm = (word >>> 11) & 1;
      const cond = (word >>> 12) & 0xf;
      const rn = (word >>> 5) & 31;
      const nzcv = word & 0xf;
      if (condHolds(cond)) {
        const rhs = isImm ? BigInt((word >>> 16) & 0x1f) : getR((word >>> 16) & 31, sf);
        const lhs = getR(rn, sf);
        if (op) setSubFlags(lhs, rhs, sf);
        else setAddFlags(lhs, rhs, sf);
      } else {
        flagN = (nzcv >>> 3) & 1;
        flagZ = (nzcv >>> 2) & 1;
        flagC = (nzcv >>> 1) & 1;
        flagV = nzcv & 1;
      }
      pc = nextPc;
      continue;
    }

    // Load/Store Pair: STP / LDP (post, signed offset, pre)
    if ((word & 0x3a000000) === 0x28000000) {
      const opc = (word >>> 30) & 3;
      const V = (word >>> 26) & 1;
      const mode = (word >>> 23) & 3; // 1=post, 2=offset, 3=pre
      const L = (word >>> 22) & 1;
      const imm7 = sext((word >>> 15) & 0x7f, 7);
      const rt2 = (word >>> 10) & 31;
      const rn = (word >>> 5) & 31;
      const rt = word & 31;
      if (V === 0 && (opc === 0 || opc === 2)) {
        const is64 = opc === 2;
        const size = is64 ? 8n : 4n;
        const off = BigInt(imm7) * size;
        const base = getXSp(rn);
        const addr = mode === 1 ? base : mask64(base + off);
        if (L) {
          if (is64) {
            setX(rt, mem.readU64(addr));
            setX(rt2, mem.readU64(addr + size));
          } else {
            setW(rt, BigInt(mem.readU32(addr)));
            setW(rt2, BigInt(mem.readU32(addr + size)));
          }
        } else {
          if (is64) {
            mem.writeU64(addr, getX(rt));
            mem.writeU64(addr + size, getX(rt2));
          } else {
            mem.writeU32(addr, getW(rt));
            mem.writeU32(addr + size, getW(rt2));
          }
        }
        if (mode === 1 || mode === 3) setXSp(rn, mask64(base + off));
        pc = nextPc;
        continue;
      }
      throw unimplError("aarch64", pc, word, steps, `ldp/stp opc=${opc} V=${V}`);
    }

    // Load/Store Unsigned Immediate
    if ((word & 0x3b000000) === 0x39000000) {
      const size = (word >>> 30) & 3;
      const V = (word >>> 26) & 1;
      const opc = (word >>> 22) & 3;
      const imm12 = BigInt((word >>> 10) & 0xfff);
      const rn = (word >>> 5) & 31;
      const rt = word & 31;
      const addr = mask64(getXSp(rn) + (imm12 << BigInt(size)));
      if (V === 0) {
        if (opc === 0) {
          // STR
          const val = getX(rt);
          if (size === 0) mem.writeU8(addr, val);
          else if (size === 1) mem.writeU16(addr, val);
          else if (size === 2) mem.writeU32(addr, val);
          else mem.writeU64(addr, val);
        } else if (opc === 1) {
          // LDR (unsigned)
          if (size === 0) setW(rt, BigInt(mem.readU8(addr)));
          else if (size === 1) setW(rt, BigInt(mem.readU16(addr)));
          else if (size === 2) setW(rt, BigInt(mem.readU32(addr)));
          else setX(rt, mem.readU64(addr));
        } else if (opc === 2) {
          // LDRS -> Xd
          if (size === 0) setX(rt, sextBig(BigInt(mem.readU8(addr)), 8));
          else if (size === 1) setX(rt, sextBig(BigInt(mem.readU16(addr)), 16));
          else if (size === 2) setX(rt, sextBig(BigInt(mem.readU32(addr)), 32));
          else throw unimplError("aarch64", pc, word, steps, "ldrs size=3");
        } else {
          // LDRS -> Wd
          if (size === 0) setW(rt, sextBig(BigInt(mem.readU8(addr)), 8));
          else if (size === 1) setW(rt, sextBig(BigInt(mem.readU16(addr)), 16));
          else throw unimplError("aarch64", pc, word, steps, `ldrs32 size=${size}`);
        }
        pc = nextPc;
        continue;
      }
      throw unimplError("aarch64", pc, word, steps, `ld/st imm V=1`);
    }

    // Load/Store Register (unscaled imm LDUR/STUR, pre/post-index imm)
    if ((word & 0x3b200000) === 0x38000000 && ((word >>> 10) & 3) !== 2) {
      const size = (word >>> 30) & 3;
      const V = (word >>> 26) & 1;
      const opc = (word >>> 22) & 3;
      const imm9 = BigInt(sext((word >>> 12) & 0x1ff, 9));
      const mode = (word >>> 10) & 3; // 0=unscaled, 1=post, 3=pre
      const rn = (word >>> 5) & 31;
      const rt = word & 31;
      const base = getXSp(rn);
      const addr = mode === 1 ? base : mask64(base + imm9);
      if (V === 0) {
        if (opc === 0) {
          const val = getX(rt);
          if (size === 0) mem.writeU8(addr, val);
          else if (size === 1) mem.writeU16(addr, val);
          else if (size === 2) mem.writeU32(addr, val);
          else mem.writeU64(addr, val);
        } else if (opc === 1) {
          if (size === 0) setW(rt, BigInt(mem.readU8(addr)));
          else if (size === 1) setW(rt, BigInt(mem.readU16(addr)));
          else if (size === 2) setW(rt, BigInt(mem.readU32(addr)));
          else setX(rt, mem.readU64(addr));
        } else if (opc === 2) {
          if (size === 0) setX(rt, sextBig(BigInt(mem.readU8(addr)), 8));
          else if (size === 1) setX(rt, sextBig(BigInt(mem.readU16(addr)), 16));
          else if (size === 2) setX(rt, sextBig(BigInt(mem.readU32(addr)), 32));
          else throw unimplError("aarch64", pc, word, steps, "ldur signed size=3");
        } else {
          if (size === 0) setW(rt, sextBig(BigInt(mem.readU8(addr)), 8));
          else if (size === 1) setW(rt, sextBig(BigInt(mem.readU16(addr)), 16));
          else throw unimplError("aarch64", pc, word, steps, "ldur signed32");
        }
        if (mode === 1 || mode === 3) setXSp(rn, mask64(base + imm9));
        pc = nextPc;
        continue;
      }
      throw unimplError("aarch64", pc, word, steps, "ldur/stur V=1");
    }

    // Load/Store Register (register offset, incl. LDRSW Xd, [Xn, Xm, LSL #2])
    if ((word & 0x3b200c00) === 0x38200800) {
      const size = (word >>> 30) & 3;
      const V = (word >>> 26) & 1;
      const opc = (word >>> 22) & 3;
      const rm = (word >>> 16) & 31;
      const option = (word >>> 13) & 7;
      const S = (word >>> 12) & 1;
      const rn = (word >>> 5) & 31;
      const rt = word & 31;
      let idx = getX(rm);
      if (option === 2)
        idx = idx & U32_MASK; // UXTW
      else if (option === 6)
        idx = sextBig(idx & U32_MASK, 32); // SXTW
      else if (option === 3)
        idx = mask64(idx); // LSL
      else if (option === 7)
        idx = s64(idx); // SXTX
      else throw unimplError("aarch64", pc, word, steps, `ld/st reg option=${option}`);
      if (S) idx = mask64(idx << BigInt(size));
      const addr = mask64(getXSp(rn) + idx);
      if (V === 0) {
        if (opc === 0) {
          const val = getX(rt);
          if (size === 0) mem.writeU8(addr, val);
          else if (size === 1) mem.writeU16(addr, val);
          else if (size === 2) mem.writeU32(addr, val);
          else mem.writeU64(addr, val);
        } else if (opc === 1) {
          if (size === 0) setW(rt, BigInt(mem.readU8(addr)));
          else if (size === 1) setW(rt, BigInt(mem.readU16(addr)));
          else if (size === 2) setW(rt, BigInt(mem.readU32(addr)));
          else setX(rt, mem.readU64(addr));
        } else if (opc === 2) {
          if (size === 0) setX(rt, sextBig(BigInt(mem.readU8(addr)), 8));
          else if (size === 1) setX(rt, sextBig(BigInt(mem.readU16(addr)), 16));
          else if (size === 2) setX(rt, sextBig(BigInt(mem.readU32(addr)), 32));
          else throw unimplError("aarch64", pc, word, steps, "ldr reg signed size=3");
        } else {
          if (size === 0) setW(rt, sextBig(BigInt(mem.readU8(addr)), 8));
          else if (size === 1) setW(rt, sextBig(BigInt(mem.readU16(addr)), 16));
          else throw unimplError("aarch64", pc, word, steps, "ldr reg signed32");
        }
        pc = nextPc;
        continue;
      }
      throw unimplError("aarch64", pc, word, steps, "ld/st reg V=1");
    }

    // Scalar Floating-Point subset emitted by aarch64-mir.ms
    // FMOV GPR <-> FP & SCVTF/UCVTF/FCVTZS/FCVTZU
    if ((word & 0x1f20fc00) === 0x1e200000) {
      const sf = (word >>> 31) & 1;
      const ftype = (word >>> 22) & 3;
      const rmode = (word >>> 19) & 3;
      const opcode = (word >>> 16) & 7;
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      const is64 = ftype === 1;
      if (rmode === 0 && opcode === 6) {
        // FMOV Xd/Wd, Dn/Sn
        setR(rd, is64 ? v[rn] : v[rn] & U32_MASK, sf);
        pc = nextPc;
        continue;
      }
      if (rmode === 0 && opcode === 7) {
        // FMOV Dd/Sd, Xn/Wn
        v[rd] = is64 ? getR(rn, sf) : getR(rn, sf) & U32_MASK;
        pc = nextPc;
        continue;
      }
      if (rmode === 0 && (opcode === 2 || opcode === 3)) {
        // SCVTF / UCVTF (64-bit int -> f32/f64)
        const iv = opcode === 2 ? Number(s64(getX(rn))) : Number(getX(rn));
        v[rd] = is64 ? f64ToBits(iv) : f32ToBits(iv);
        pc = nextPc;
        continue;
      }
      if (rmode === 3 && (opcode === 0 || opcode === 1)) {
        // FCVTZS / FCVTZU
        const fv = is64 ? bitsToF64(v[rn]) : bitsToF32(v[rn]);
        if (Number.isNaN(fv)) setX(rd, 0n);
        else if (opcode === 0) {
          const t = Math.trunc(fv);
          setX(rd, t >= 9223372036854775808 ? I64_MAX : t <= -9223372036854775808 ? I64_MIN : BigInt(t));
        } else {
          const t = Math.trunc(fv);
          setX(rd, t <= 0 ? 0n : t >= 18446744073709551616 ? U64_MASK : BigInt(t));
        }
        pc = nextPc;
        continue;
      }
    }

    // FP 1-source: FNEG/FABS/FSQRT/FRINT/FCVT
    if ((word & 0x5f207c00) === 0x1e204000) {
      const ftype = (word >>> 22) & 3;
      const opc = (word >>> 15) & 0x3f;
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      const is64 = ftype === 1;
      const a = is64 ? bitsToF64(v[rn]) : bitsToF32(v[rn]);
      if (opc === 1) v[rd] = is64 ? f64ToBits(Math.abs(a)) : f32ToBits(Math.abs(a));
      else if (opc === 2) v[rd] = is64 ? f64ToBits(-a) : f32ToBits(-a);
      else if (opc === 3) v[rd] = is64 ? f64ToBits(Math.sqrt(a)) : f32ToBits(Math.sqrt(a));
      else if (opc === 4)
        v[rd] = f32ToBits(a); // FCVT S, D
      else if (opc === 5)
        v[rd] = f64ToBits(a); // FCVT D, S
      else if (opc === 8) v[rd] = is64 ? f64ToBits(Math.round(a)) : f32ToBits(Math.round(a));
      else if (opc === 9) v[rd] = is64 ? f64ToBits(Math.ceil(a)) : f32ToBits(Math.ceil(a));
      else if (opc === 10) v[rd] = is64 ? f64ToBits(Math.floor(a)) : f32ToBits(Math.floor(a));
      else if (opc === 11) v[rd] = is64 ? f64ToBits(Math.trunc(a)) : f32ToBits(Math.trunc(a));
      else throw unimplError("aarch64", pc, word, steps, `fp1 opc=${opc}`);
      pc = nextPc;
      continue;
    }

    // FP 2-source: FMUL/FDIV/FADD/FSUB/FMAX/FMIN
    if ((word & 0x5f200c00) === 0x1e200800) {
      const ftype = (word >>> 22) & 3;
      const rm = (word >>> 16) & 31;
      const opc = (word >>> 12) & 0xf;
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      const is64 = ftype === 1;
      const a = is64 ? bitsToF64(v[rn]) : bitsToF32(v[rn]);
      const b = is64 ? bitsToF64(v[rm]) : bitsToF32(v[rm]);
      let r;
      if (opc === 0) r = a * b;
      else if (opc === 1) r = a / b;
      else if (opc === 2) r = a + b;
      else if (opc === 3) r = a - b;
      else if (opc === 4) r = Math.max(a, b);
      else if (opc === 5) r = Math.min(a, b);
      else throw unimplError("aarch64", pc, word, steps, `fp2 opc=${opc}`);
      v[rd] = is64 ? f64ToBits(r) : f32ToBits(r);
      pc = nextPc;
      continue;
    }

    // FCMP
    if ((word & 0x5f203c00) === 0x1e202000) {
      const ftype = (word >>> 22) & 3;
      const rm = (word >>> 16) & 31;
      const rn = (word >>> 5) & 31;
      const is64 = ftype === 1;
      const a = is64 ? bitsToF64(v[rn]) : bitsToF32(v[rn]);
      const b = (word & 0x18) === 0x08 ? 0 : is64 ? bitsToF64(v[rm]) : bitsToF32(v[rm]);
      setFpCmpFlags(a, b);
      pc = nextPc;
      continue;
    }

    // FMADD
    if ((word & 0x5f208000) === 0x1f000000) {
      const ftype = (word >>> 22) & 3;
      const rm = (word >>> 16) & 31;
      const ra = (word >>> 10) & 31;
      const rn = (word >>> 5) & 31;
      const rd = word & 31;
      const is64 = ftype === 1;
      const a = is64 ? bitsToF64(v[rn]) : bitsToF32(v[rn]);
      const b = is64 ? bitsToF64(v[rm]) : bitsToF32(v[rm]);
      const c = is64 ? bitsToF64(v[ra]) : bitsToF32(v[ra]);
      v[rd] = is64 ? f64ToBits(a * b + c) : f32ToBits(a * b + c);
      pc = nextPc;
      continue;
    }

    // DMB (barriers are no-ops in single-threaded emulator)
    if ((word & 0xfffff0ff) >>> 0 === 0xd50330bf) {
      pc = nextPc;
      continue;
    }

    // LDARB / LDARH / LDAR
    if ((word & 0x3ffffc00) >>> 0 === 0x08dffc00) {
      const size = (word >>> 30) & 3;
      const rn = (word >>> 5) & 31;
      const rt = word & 31;
      const addr = mask64(getXSp(rn));
      let val;
      if (size === 0) val = BigInt(mem.readU8(addr));
      else if (size === 1) val = BigInt(mem.readU16(addr));
      else if (size === 2) val = BigInt(mem.readU32(addr));
      else val = mem.readU64(addr);
      setX(rt, val);
      pc = nextPc;
      continue;
    }

    // STLRB / STLRH / STLR
    if ((word & 0x3ffffc00) >>> 0 === 0x089ffc00) {
      const size = (word >>> 30) & 3;
      const rn = (word >>> 5) & 31;
      const rt = word & 31;
      const addr = mask64(getXSp(rn));
      const val = getX(rt);
      if (size === 0) mem.writeU8(addr, val);
      else if (size === 1) mem.writeU16(addr, val);
      else if (size === 2) mem.writeU32(addr, val);
      else mem.writeU64(addr, val);
      pc = nextPc;
      continue;
    }

    // LDAXR (32/64-bit)
    if ((word & 0xbffffc00) >>> 0 === 0x885ffc00) {
      const size = (word >>> 30) & 3;
      const rn = (word >>> 5) & 31;
      const rt = word & 31;
      const addr = mask64(getXSp(rn));
      setX(rt, size === 3 ? mem.readU64(addr) : BigInt(mem.readU32(addr)));
      pc = nextPc;
      continue;
    }

    // STLXR (32/64-bit)
    if ((word & 0xbfe0fc00) >>> 0 === 0x8800fc00) {
      const size = (word >>> 30) & 3;
      const rs = (word >>> 16) & 31;
      const rn = (word >>> 5) & 31;
      const rt = word & 31;
      const addr = mask64(getXSp(rn));
      const val = getX(rt);
      if (size === 3) mem.writeU64(addr, val);
      else mem.writeU32(addr, val);
      setX(rs, 0n);
      pc = nextPc;
      continue;
    }

    throw unimplError("aarch64", pc, word, steps);
  }

  throw new Error(
    `[aarch64] Step limit exceeded (${maxSteps}) at pc=${hex(pc, 16)} insn=${hex(mem._readU32Raw(pc), 8)}`,
  );
}

// ─── RISC-V 64 (RV64IMAFD) Emulator ──────────────────────────────────────────
function rvIImm(w) {
  return BigInt(w >> 20);
}
function rvSImm(w) {
  const imm = ((w >>> 25) << 5) | ((w >>> 7) & 0x1f);
  return BigInt(sext(imm, 12));
}
function rvBImm(w) {
  const imm =
    (((w >>> 31) & 1) << 12) | (((w >>> 7) & 1) << 11) | (((w >>> 25) & 0x3f) << 5) | (((w >>> 8) & 0xf) << 1);
  return BigInt(sext(imm, 13));
}
function rvUImm(w) {
  return BigInt((w & 0xfffff000) | 0); // sign-extended upper 20 bits << 12
}
function rvJImm(w) {
  const imm =
    (((w >>> 31) & 1) << 20) | (((w >>> 12) & 0xff) << 12) | (((w >>> 20) & 1) << 11) | (((w >>> 21) & 0x3ff) << 1);
  return BigInt(sext(imm, 21));
}
function mulHighSigned64(a, b) {
  return (s64(a) * s64(b)) >> 64n;
}
function mulHighUnsigned64(a, b) {
  return (mask64(a) * mask64(b)) >> 64n;
}
function mulHighSU64(a, b) {
  return (s64(a) * mask64(b)) >> 64n;
}

export function emulateRiscv64(elfBufOrLoaded, options = {}) {
  const loaded = elfBufOrLoaded.mem ? elfBufOrLoaded : loadElf64(elfBufOrLoaded, options);
  const { eMachine, eEntry, mem } = loaded;
  if (eMachine !== EM_RISCV) {
    throw new Error(`Expected EM_RISCV (${EM_RISCV}), got ${eMachine}`);
  }
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const stackSize = BigInt(options.stackSize ?? DEFAULT_STACK_SIZE);
  const trace = Boolean(options.trace);

  const x = new BigUint64Array(32);
  x[2] = 0x7fff0000n; // sp (16-byte aligned)
  const f = new BigUint64Array(32);
  let pc = eEntry;
  const sys = makeSyscallState(mem);

  // Map writable stack region [sp - stackSize, sp) (non-executable)
  mem.addMapping(x[2] - stackSize, x[2], PF_R | PF_W, "stack");

  const getX = (r) => (r === 0 ? 0n : x[r]);
  const setX = (r, val) => {
    if (r !== 0) x[r] = mask64(val);
  };

  let steps = 0;
  while (steps < maxSteps) {
    const word = mem.fetchU32(pc);
    if (trace) {
      console.error(`[RV64 #${steps}] pc=${hex(pc, 12)} insn=${hex(word, 8)} a0=${hex(x[10], 16)} sp=${hex(x[2], 12)}`);
    }
    steps += 1;
    let nextPc = pc + 4n;

    const opc = word & 0x7f;
    const rd = (word >>> 7) & 0x1f;
    const f3 = (word >>> 12) & 0x7;
    const rs1 = (word >>> 15) & 0x1f;
    const rs2 = (word >>> 20) & 0x1f;
    const f7 = (word >>> 25) & 0x7f;

    switch (opc) {
      case 0x37: // LUI
        setX(rd, rvUImm(word));
        break;
      case 0x17: // AUIPC
        setX(rd, pc + rvUImm(word));
        break;
      case 0x6f: // JAL
        setX(rd, nextPc);
        nextPc = mask64(pc + rvJImm(word));
        break;
      case 0x67: {
        // JALR
        const target = (getX(rs1) + rvIImm(word)) & ~1n;
        setX(rd, nextPc);
        nextPc = mask64(target);
        break;
      }
      case 0x63: {
        // BRANCH
        const a = getX(rs1);
        const b = getX(rs2);
        let taken = false;
        if (f3 === 0)
          taken = a === b; // BEQ
        else if (f3 === 1)
          taken = a !== b; // BNE
        else if (f3 === 4)
          taken = s64(a) < s64(b); // BLT
        else if (f3 === 5)
          taken = s64(a) >= s64(b); // BGE
        else if (f3 === 6)
          taken = a < b; // BLTU
        else if (f3 === 7)
          taken = a >= b; // BGEU
        else throw unimplError("riscv64", pc, word, steps, `BRANCH f3=${f3}`);
        if (taken) nextPc = mask64(pc + rvBImm(word));
        break;
      }
      case 0x03: {
        // LOAD
        const addr = mask64(getX(rs1) + rvIImm(word));
        if (f3 === 0)
          setX(rd, sextBig(BigInt(mem.readU8(addr)), 8)); // LB
        else if (f3 === 1)
          setX(rd, sextBig(BigInt(mem.readU16(addr)), 16)); // LH
        else if (f3 === 2)
          setX(rd, sextBig(BigInt(mem.readU32(addr)), 32)); // LW
        else if (f3 === 3)
          setX(rd, mem.readU64(addr)); // LD
        else if (f3 === 4)
          setX(rd, BigInt(mem.readU8(addr))); // LBU
        else if (f3 === 5)
          setX(rd, BigInt(mem.readU16(addr))); // LHU
        else if (f3 === 6)
          setX(rd, BigInt(mem.readU32(addr))); // LWU
        else throw unimplError("riscv64", pc, word, steps, `LOAD f3=${f3}`);
        break;
      }
      case 0x23: {
        // STORE
        const addr = mask64(getX(rs1) + rvSImm(word));
        const val = getX(rs2);
        if (f3 === 0)
          mem.writeU8(addr, val); // SB
        else if (f3 === 1)
          mem.writeU16(addr, val); // SH
        else if (f3 === 2)
          mem.writeU32(addr, val); // SW
        else if (f3 === 3)
          mem.writeU64(addr, val); // SD
        else throw unimplError("riscv64", pc, word, steps, `STORE f3=${f3}`);
        break;
      }
      case 0x13: {
        // OP-IMM (RV64I)
        const a = getX(rs1);
        const imm = rvIImm(word);
        const sh = BigInt((word >>> 20) & 0x3f);
        const f6 = word >>> 26;
        if (f3 === 0)
          setX(rd, a + imm); // ADDI
        else if (f3 === 1)
          setX(rd, a << sh); // SLLI
        else if (f3 === 2)
          setX(rd, s64(a) < imm ? 1n : 0n); // SLTI
        else if (f3 === 3)
          setX(rd, a < mask64(imm) ? 1n : 0n); // SLTIU
        else if (f3 === 4)
          setX(rd, a ^ imm); // XORI
        else if (f3 === 5) {
          if (f6 === 0)
            setX(rd, a >> sh); // SRLI
          else if (f6 === 0x10)
            setX(rd, s64(a) >> sh); // SRAI
          else throw unimplError("riscv64", pc, word, steps, `OP-IMM shift f6=${f6}`);
        } else if (f3 === 6)
          setX(rd, a | imm); // ORI
        else if (f3 === 7) setX(rd, a & imm); // ANDI
        break;
      }
      case 0x1b: {
        // OP-IMM-32 (RV64I)
        const a = s32(getX(rs1));
        const imm = rvIImm(word);
        const sh = BigInt((word >>> 20) & 0x1f);
        if (f3 === 0)
          setX(rd, s32(a + imm)); // ADDIW
        else if (f3 === 1 && f7 === 0)
          setX(rd, s32(a << sh)); // SLLIW
        else if (f3 === 5 && f7 === 0)
          setX(rd, s32(mask32(a) >> sh)); // SRLIW
        else if (f3 === 5 && f7 === 0x20)
          setX(rd, s32(a >> sh)); // SRAIW
        else throw unimplError("riscv64", pc, word, steps, `OP-IMM-32 f3=${f3} f7=${f7}`);
        break;
      }
      case 0x33: {
        // OP (RV64I + M)
        const a = getX(rs1);
        const b = getX(rs2);
        const sh = b & 63n;
        if (f7 === 0x00) {
          if (f3 === 0) setX(rd, a + b);
          else if (f3 === 1) setX(rd, a << sh);
          else if (f3 === 2) setX(rd, s64(a) < s64(b) ? 1n : 0n);
          else if (f3 === 3) setX(rd, a < b ? 1n : 0n);
          else if (f3 === 4) setX(rd, a ^ b);
          else if (f3 === 5) setX(rd, a >> sh);
          else if (f3 === 6) setX(rd, a | b);
          else if (f3 === 7) setX(rd, a & b);
        } else if (f7 === 0x20) {
          if (f3 === 0) setX(rd, a - b);
          else if (f3 === 5) setX(rd, s64(a) >> sh);
          else throw unimplError("riscv64", pc, word, steps, `OP f7=0x20 f3=${f3}`);
        } else if (f7 === 0x01) {
          // RV64M
          if (f3 === 0)
            setX(rd, a * b); // MUL
          else if (f3 === 1)
            setX(rd, mulHighSigned64(a, b)); // MULH
          else if (f3 === 2)
            setX(rd, mulHighSU64(a, b)); // MULHSU
          else if (f3 === 3)
            setX(rd, mulHighUnsigned64(a, b)); // MULHU
          else if (f3 === 4) {
            // DIV
            const sa = s64(a);
            const sb = s64(b);
            if (sb === 0n) setX(rd, U64_MASK);
            else if (sa === I64_MIN && sb === -1n) setX(rd, I64_MIN);
            else setX(rd, sa / sb);
          } else if (f3 === 5) {
            // DIVU
            setX(rd, b === 0n ? U64_MASK : a / b);
          } else if (f3 === 6) {
            // REM
            const sa = s64(a);
            const sb = s64(b);
            if (sb === 0n) setX(rd, a);
            else if (sa === I64_MIN && sb === -1n) setX(rd, 0n);
            else setX(rd, sa % sb);
          } else if (f3 === 7) {
            // REMU
            setX(rd, b === 0n ? a : a % b);
          }
        } else {
          throw unimplError("riscv64", pc, word, steps, `OP f7=${hex(f7, 2)} f3=${f3}`);
        }
        break;
      }
      case 0x3b: {
        // OP-32 (RV64I + M)
        const a = s32(getX(rs1));
        const b = s32(getX(rs2));
        const ua = mask32(getX(rs1));
        const ub = mask32(getX(rs2));
        const sh = ub & 31n;
        if (f7 === 0x00) {
          if (f3 === 0) setX(rd, s32(a + b));
          else if (f3 === 1) setX(rd, s32(ua << sh));
          else if (f3 === 5) setX(rd, s32(ua >> sh));
          else throw unimplError("riscv64", pc, word, steps, `OP-32 f7=0 f3=${f3}`);
        } else if (f7 === 0x20) {
          if (f3 === 0) setX(rd, s32(a - b));
          else if (f3 === 5) setX(rd, s32(a >> sh));
          else throw unimplError("riscv64", pc, word, steps, `OP-32 f7=0x20 f3=${f3}`);
        } else if (f7 === 0x01) {
          if (f3 === 0)
            setX(rd, s32(a * b)); // MULW
          else if (f3 === 4) {
            setX(rd, b === 0n ? U64_MASK : a === I32_MIN && b === -1n ? I32_MIN : s32(a / b));
          } else if (f3 === 5) {
            setX(rd, ub === 0n ? U64_MASK : s32(ua / ub));
          } else if (f3 === 6) {
            setX(rd, b === 0n ? a : a === I32_MIN && b === -1n ? 0n : s32(a % b));
          } else if (f3 === 7) {
            setX(rd, ub === 0n ? s32(ua) : s32(ua % ub));
          } else {
            throw unimplError("riscv64", pc, word, steps, `OP-32M f3=${f3}`);
          }
        } else {
          throw unimplError("riscv64", pc, word, steps, `OP-32 f7=${hex(f7, 2)} f3=${f3}`);
        }
        break;
      }
      case 0x0f: // FENCE / FENCE.I
        break;
      case 0x2f: {
        // AMO (RV-A: LR/SC)
        const funct5 = (word >>> 27) & 0x1f;
        const addr = mask64(getX(rs1));
        if (funct5 === 0x02) {
          if (f3 === 2) setX(rd, sextBig(BigInt(mem.readU32(addr)), 32));
          else if (f3 === 3) setX(rd, mem.readU64(addr));
          else throw unimplError("riscv64", pc, word, steps, `LR f3=${f3}`);
        } else if (funct5 === 0x03) {
          if (f3 === 2) mem.writeU32(addr, getX(rs2));
          else if (f3 === 3) mem.writeU64(addr, getX(rs2));
          else throw unimplError("riscv64", pc, word, steps, `SC f3=${f3}`);
          setX(rd, 0n);
        } else {
          throw unimplError("riscv64", pc, word, steps, `AMO funct5=${hex(funct5, 2)} f3=${f3}`);
        }
        break;
      }
      case 0x73: {
        // SYSTEM
        if (word === 0x00000073) {
          // ECALL
          const res = handleLinuxSyscall(sys, mem, x[17], x[10], x[11], x[12]);
          if (res.exited) {
            return {
              arch: "riscv64",
              entry: eEntry,
              steps,
              exitCode: res.exitCode,
              rawExitCode: res.rawExitCode,
              stdout: Buffer.concat(sys.stdout).toString("utf8"),
              stderr: Buffer.concat(sys.stderr).toString("utf8"),
              textWrites: mem.textWrites,
            };
          }
          setX(10, res.ret);
        } else if (word === 0x00100073) {
          throw unimplError("riscv64", pc, word, steps, "EBREAK trap");
        } else if (word === 0x10500073) {
          // WFI -> halt
          return {
            arch: "riscv64",
            entry: eEntry,
            steps,
            exitCode: Number(x[10] & 0xffn),
            rawExitCode: Number(s32(x[10])),
            stdout: Buffer.concat(sys.stdout).toString("utf8"),
            stderr: Buffer.concat(sys.stderr).toString("utf8"),
            textWrites: mem.textWrites,
          };
        } else {
          throw unimplError("riscv64", pc, word, steps, "SYSTEM");
        }
        break;
      }
      case 0x07: {
        // LOAD-FP
        const addr = mask64(getX(rs1) + rvIImm(word));
        if (f3 === 2)
          f[rd] = BigInt(mem.readU32(addr)); // FLW
        else if (f3 === 3)
          f[rd] = mem.readU64(addr); // FLD
        else throw unimplError("riscv64", pc, word, steps, `LOAD-FP f3=${f3}`);
        break;
      }
      case 0x27: {
        // STORE-FP
        const addr = mask64(getX(rs1) + rvSImm(word));
        if (f3 === 2)
          mem.writeU32(addr, f[rs2]); // FSW
        else if (f3 === 3)
          mem.writeU64(addr, f[rs2]); // FSD
        else throw unimplError("riscv64", pc, word, steps, `STORE-FP f3=${f3}`);
        break;
      }
      case 0x43: {
        // FMADD.S / FMADD.D
        const fmt = (word >>> 25) & 3;
        const rs3 = (word >>> 27) & 0x1f;
        if (fmt === 0) f[rd] = f32ToBits(bitsToF32(f[rs1]) * bitsToF32(f[rs2]) + bitsToF32(f[rs3]));
        else if (fmt === 1) f[rd] = f64ToBits(bitsToF64(f[rs1]) * bitsToF64(f[rs2]) + bitsToF64(f[rs3]));
        else throw unimplError("riscv64", pc, word, steps, `FMADD fmt=${fmt}`);
        break;
      }
      case 0x53: {
        // OP-FP
        const isD = (f7 & 1) === 1;
        const readF = (r) => (isD ? bitsToF64(f[r]) : bitsToF32(f[r]));
        const writeF = (r, val) => {
          f[r] = isD ? f64ToBits(val) : f32ToBits(val);
        };
        if (f7 === 0x00 || f7 === 0x01) writeF(rd, readF(rs1) + readF(rs2));
        else if (f7 === 0x04 || f7 === 0x05) writeF(rd, readF(rs1) - readF(rs2));
        else if (f7 === 0x08 || f7 === 0x09) writeF(rd, readF(rs1) * readF(rs2));
        else if (f7 === 0x0c || f7 === 0x0d) writeF(rd, readF(rs1) / readF(rs2));
        else if (f7 === 0x2c || f7 === 0x2d) writeF(rd, Math.sqrt(readF(rs1)));
        else if (f7 === 0x10 || f7 === 0x11) {
          // FSGNJ / FSGNJN / FSGNJX
          const mask = isD ? U64_MASK : U32_MASK;
          const sign = isD ? 1n << 63n : 1n << 31n;
          const s1 = f[rs1] & mask;
          const s2 = f[rs2] & mask;
          if (f3 === 0) f[rd] = (s1 & ~sign) | (s2 & sign);
          else if (f3 === 1) f[rd] = (s1 & ~sign) | (~s2 & sign);
          else if (f3 === 2) f[rd] = (s1 & ~sign) | ((s1 ^ s2) & sign);
          else throw unimplError("riscv64", pc, word, steps, `FSGNJ f3=${f3}`);
        } else if (f7 === 0x14 || f7 === 0x15) {
          const a = readF(rs1);
          const b = readF(rs2);
          writeF(rd, f3 === 0 ? Math.min(a, b) : Math.max(a, b));
        } else if (f7 === 0x50 || f7 === 0x51) {
          const a = readF(rs1);
          const b = readF(rs2);
          if (f3 === 2)
            setX(rd, a === b ? 1n : 0n); // FEQ
          else if (f3 === 1)
            setX(rd, a < b ? 1n : 0n); // FLT
          else if (f3 === 0)
            setX(rd, a <= b ? 1n : 0n); // FLE
          else throw unimplError("riscv64", pc, word, steps, `FCMP f3=${f3}`);
        } else if (f7 === 0x20 && rs2 === 1) {
          f[rd] = f32ToBits(bitsToF64(f[rs1])); // FCVT.S.D
        } else if (f7 === 0x21 && rs2 === 0) {
          f[rd] = f64ToBits(bitsToF32(f[rs1])); // FCVT.D.S
        } else if (f7 === 0x60 || f7 === 0x61) {
          // FCVT.W.[SD] / FCVT.WU.[SD]
          const val = Math.trunc(readF(rs1));
          setX(rd, rs2 === 0 ? s32(BigInt(val || 0)) : BigInt((val || 0) >>> 0));
        } else if (f7 === 0x68 || f7 === 0x69) {
          // FCVT.[SD].W / FCVT.[SD].WU
          const iv = rs2 === 0 ? Number(s32(getX(rs1))) : Number(mask32(getX(rs1)));
          writeF(rd, iv);
        } else {
          throw unimplError("riscv64", pc, word, steps, `OP-FP f7=${hex(f7, 2)} f3=${f3}`);
        }
        break;
      }
      default:
        throw unimplError("riscv64", pc, word, steps, `opcode=${hex(opc, 2)}`);
    }

    pc = nextPc;
  }

  throw new Error(
    `[riscv64] Step limit exceeded (${maxSteps}) at pc=${hex(pc, 16)} insn=${hex(mem._readU32Raw(pc), 8)}`,
  );
}

// ─── Unified ELF64 Entrypoint ────────────────────────────────────────────────
export function emulateElf64(elfBufferOrPath, options = {}) {
  const buf =
    typeof elfBufferOrPath === "string"
      ? fs.readFileSync(elfBufferOrPath)
      : Buffer.isBuffer(elfBufferOrPath)
        ? elfBufferOrPath
        : Buffer.from(elfBufferOrPath);
  const loaded = loadElf64(buf, options);
  if (loaded.eMachine === EM_AARCH64) return emulateAArch64(loaded, options);
  if (loaded.eMachine === EM_RISCV) return emulateRiscv64(loaded, options);
  throw new Error(`Unsupported ELF64 e_machine=${loaded.eMachine} (expected 183=AArch64 or 243=RISC-V)`);
}

// ─── CLI ─────────────────────────────────────────────────────────────────────
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const fileArg = args.find((a) => !a.startsWith("--"));
  if (!fileArg) {
    console.error("Usage: emulate-multi-target.mjs <program.elf> [--max-steps=N] [--trace]");
    process.exit(2);
  }
  const maxArg = args.find((a) => a.startsWith("--max-steps="));
  const maxSteps = maxArg ? Number(maxArg.slice("--max-steps=".length)) : DEFAULT_MAX_STEPS;
  const trace = args.includes("--trace");
  try {
    const res = emulateElf64(fileArg, { maxSteps, trace });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    process.exit(res.exitCode);
  } catch (err) {
    console.error(err.message);
    process.exit(126);
  }
}
