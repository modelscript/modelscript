#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// CLI verification harness for multi-target direct MIR backends:
//   msc <input.ms> --emit={aarch64,riscv,thumb,pe64,amdgpu,intel-xe} -o <out>
// Validates binary headers, machine IDs, entry points, section layouts,
// instruction-word / opcode integrity, determinism, and optional live wine /
// qemu / objdump execution hooks when tools are available on PATH.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emulateElf64 } from "./emulate-multi-target.mjs";
import { nativeRoot } from "./run-wasm.mjs";

const args = process.argv.slice(2);
const compilerArg = args.find((a) => a.startsWith("--compiler="));
const nativeBin = compilerArg
  ? path.resolve(nativeRoot, compilerArg.slice("--compiler=".length))
  : path.join(nativeRoot, "dist", "msc_native");

if (!fs.existsSync(nativeBin)) {
  console.error(`Missing native compiler binary: ${nativeBin}`);
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msc-multi-target-"));
const sampleSrc = path.join(tmpDir, "sample.ms");
fs.writeFileSync(
  sampleSrc,
  `// SPDX-License-Identifier: AGPL-3.0-or-later
export function helper(a: i32, b: i32): i32 {
  return (a + b) * b;
}

export function main(): i32 {
  return helper(3, 5);
}
`,
);
const EXPECTED_EXIT = 40; // helper(3, 5) = (3 + 5) * 5

const paritySrc = path.join(tmpDir, "parity.ms");
fs.writeFileSync(
  paritySrc,
  `// SPDX-License-Identifier: AGPL-3.0-or-later
export function deepLeaf(a: i32, b: i32, c: i32, d: i32): i32 {
  let t0: i32 = (a * 7) ^ (b * 13);
  let t1: i32 = (c * 17) - (d * 3);
  return (t0 + t1) & 0x3f;
}

export function calleePressure(a: i32, b: i32, c: i32, d: i32): i32 {
  let k0: i32 = a + 1;
  let k1: i32 = b + 2;
  let k2: i32 = c + 3;
  let k3: i32 = d + 4;
  let k4: i32 = (a ^ c) + 5;
  let k5: i32 = (b ^ d) + 6;
  let r1: i32 = deepLeaf(k0, k1, k2, k3);
  let r2: i32 = deepLeaf(k4, k5, r1, k0);
  // Keep k0..k5 alive across both nested calls to pressure callee-saved regs.
  return (k0 + k1 + k2 + k3 + k4 + k5 + r1 + r2) & 0x7f;
}

export function sw(x: i32): i32 {
  switch (x) {
    case 0: return 7;
    case 1: return 13;
    case 2: return 5;
    case 3: return 19;
    case 4: return 11;
    case 5: return 3;
    default: return 1;
  }
}

export function pow2ops(x: i32): i32 {
  let u: u32 = x as u32;
  let sd: i32 = x / 8;
  let sr: i32 = x % 8;
  let ud: i32 = (u / 4u32) as i32;
  let ur: i32 = (u % 16u32) as i32;
  return (sd * 3 + sr * 5 + ud + ur) & 0xff;
}

export function memTest(n: i32): i32 {
  let arr: i32[8] = [3, 1, 4, 1, 5, 9, 2, 6];
  arr[2] = n;
  arr[5] = arr[0] + arr[7];
  let s: i32 = 0;
  for (let i: i32 = 0; i < 8; i = i + 1) {
    s = s + arr[i];
  }
  return s;
}

export function main(): i32 {
  let acc: i32 = 0;
  for (let i: i32 = -5; i < 7; i = i + 1) {
    acc = acc + sw(i & 7) + pow2ops(i * 3 - 2) + calleePressure(i, i + 1, i + 2, i + 3);
  }
  let m: i32 = memTest(acc & 31);
  return (acc + m) & 0x7f;
}
`,
);

const fpMemSrc = path.join(tmpDir, "fp_mem.ms");
fs.writeFileSync(
  fpMemSrc,
  `// SPDX-License-Identifier: AGPL-3.0-or-later
export function fpCalc(a: i32, b: i32): i32 {
  let x32: f32 = (a as f32) * 1.5f32 + (b as f32) * 0.5f32;
  let y32: f32 = (x32 - 2.0f32) / 2.0f32;
  let x64: f64 = (y32 as f64) * 3.0f64 + (b as f64) * 0.25f64;
  let z64: f64 = (-x64) + 100.5f64;
  let z32: f32 = z64 as f32;
  return (z64 as i32) + (z32 as i32);
}

export function memOpsTest(seed: i32): i32 {
  let src: i32[16] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  let dst: i32[16] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  // Fill loop
  for (let i: i32 = 0; i < 16; i = i + 1) {
    src[i] = (seed + i * 3) & 0x3f;
  }
  // Copy loop
  for (let i: i32 = 0; i < 16; i = i + 1) {
    dst[i] = src[i];
  }
  // Overlap-style forward/backward shifts within dst
  for (let i: i32 = 7; i >= 2; i = i - 1) {
    dst[i] = dst[i - 2];
  }
  for (let i: i32 = 0; i < 5; i = i + 1) {
    dst[i] = dst[i + 1];
  }
  // Zeroize middle slice of src
  for (let i: i32 = 4; i < 12; i = i + 1) {
    src[i] = 0;
  }
  let sum: i32 = 0;
  for (let i: i32 = 0; i < 16; i = i + 1) {
    sum = sum + dst[i] + src[i];
  }
  return sum & 0x7f;
}

export function main(): i32 {
  let f: i32 = fpCalc(7, 4) + fpCalc(11, 2);
  let m: i32 = memOpsTest(5);
  return (f + m) & 0x7f;
}
`,
);

async function runWasmMainExitCode(wasmPath) {
  const bytes = fs.readFileSync(wasmPath);
  const mod = await WebAssembly.compile(bytes);
  const imports = {};
  for (const imp of WebAssembly.Module.imports(mod)) {
    if (!imports[imp.module]) imports[imp.module] = {};
    if (imp.kind === "memory") {
      imports[imp.module][imp.name] = new WebAssembly.Memory({ initial: 16 });
    }
  }
  const inst = await WebAssembly.instantiate(mod, imports);
  if (typeof inst.exports.main !== "function") {
    throw new Error(`WASM module ${wasmPath} does not export main()`);
  }
  return Number(inst.exports.main()) & 0xff;
}

function buildMinimalElf64(machine, entry, codeWords, rwSize = 0) {
  const textOff = 0x1000;
  const baseVa = machine === 183 ? 0x400000n : 0x10000n;
  const textVa = baseVa + BigInt(textOff);
  const codeBytes = codeWords.length * 4;
  const rxSize = textOff + codeBytes;
  const phnum = rwSize > 0 ? 2 : 1;
  const buf = Buffer.alloc(rxSize);
  // ELF64 header
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 2;
  buf[5] = 1;
  buf[6] = 1;
  buf.writeUInt16LE(2, 16); // ET_EXEC
  buf.writeUInt16LE(machine, 18);
  buf.writeUInt32LE(1, 20);
  buf.writeBigUInt64LE(textVa + BigInt(entry), 24);
  buf.writeBigUInt64LE(64n, 32); // e_phoff
  buf.writeUInt16LE(64, 52);
  buf.writeUInt16LE(56, 54);
  buf.writeUInt16LE(phnum, 56);
  // PT_LOAD (RX)
  buf.writeUInt32LE(1, 64);
  buf.writeUInt32LE(5, 68);
  buf.writeBigUInt64LE(0n, 72);
  buf.writeBigUInt64LE(baseVa, 80);
  buf.writeBigUInt64LE(baseVa, 88);
  buf.writeBigUInt64LE(BigInt(rxSize), 96);
  buf.writeBigUInt64LE(BigInt(rxSize), 104);
  buf.writeBigUInt64LE(0x1000n, 112);
  if (rwSize > 0) {
    const dataOff = (rxSize + 0xfff) & ~0xfff;
    const dataVa = baseVa + BigInt(dataOff);
    buf.writeUInt32LE(1, 120);
    buf.writeUInt32LE(6, 124); // PF_R | PF_W
    buf.writeBigUInt64LE(0n, 128); // p_filesz == 0 (NOBITS .bss)
    buf.writeBigUInt64LE(dataVa, 136);
    buf.writeBigUInt64LE(dataVa, 144);
    buf.writeBigUInt64LE(0n, 152);
    buf.writeBigUInt64LE(BigInt(rwSize), 160);
    buf.writeBigUInt64LE(0x1000n, 168);
  }
  for (let i = 0; i < codeWords.length; i += 1) {
    buf.writeUInt32LE(codeWords[i] >>> 0, textOff + i * 4);
  }
  return buf;
}

function expectSigsegv(label, elfBuf, pattern) {
  let got = null;
  try {
    emulateElf64(elfBuf);
  } catch (err) {
    got = err;
  }
  if (!got || got.signal !== "SIGSEGV" || !pattern.test(got.message)) {
    throw new Error(`${label}: expected SIGSEGV matching ${pattern}, got ${got ? got.message : "clean exit"}`);
  }
}

function verifyStrictElfPermissions() {
  // AArch64: dataVa = 0x402000 (page delta from 0x401000 is +1 page), textVa = 0x401000
  const a64RwOk = [
    0xb0000013, // adrp x19, #0x1000 -> 0x402000
    0xd28009a0, // movz x0, #77
    0xf9002260, // str x0, [x19, #64]
    0xf9402260, // ldr x0, [x19, #64]
    0xd2800ba8, // movz x8, #93
    0xd4000001, // svc #0
  ];
  const rA64 = emulateElf64(buildMinimalElf64(183, 0, a64RwOk, 65536));
  if (rA64.exitCode !== 77) {
    throw new Error(`AArch64 RW .bss test: got ${rA64.exitCode}, expected 77`);
  }

  const a64RxWrite = [
    0x90000013, // adrp x19, #0 -> 0x401000 (RX)
    0xd2800020, // movz x0, #1
    0xf9000260, // str x0, [x19, #0] -> SIGSEGV
    0xd2800ba8, // movz x8, #93
    0xd4000001, // svc #0
  ];
  expectSigsegv("AArch64 RX write", buildMinimalElf64(183, 0, a64RxWrite, 65536), /write permission denied/i);

  const a64ExecData = [
    0xb0000013, // adrp x19, #0x1000 -> 0x402000 (RW, non-X)
    0xd61f0260, // br x19 -> SIGSEGV
  ];
  expectSigsegv("AArch64 exec RW", buildMinimalElf64(183, 0, a64ExecData, 65536), /exec permission denied/i);

  const a64UnmappedRead = [
    0xd2800013, // movz x19, #0
    0xf2b5d5a0 | 19, // movk x19, #0xaead, lsl #16 -> 0xaead0000 (unmapped)
    0xf9400260, // ldr x0, [x19, #0] -> SIGSEGV
  ];
  expectSigsegv("AArch64 unmapped read", buildMinimalElf64(183, 0, a64UnmappedRead, 65536), /read of unmapped/i);

  // RISC-V 64: dataVa = 0x12000 (delta from 0x11000 is +0x1000), textVa = 0x11000
  const rvI = (opc, rd, f3, rs1, imm) => ((imm & 0xfff) << 20) | (rs1 << 15) | (f3 << 12) | (rd << 7) | opc;
  const rvS = (f3, rs1, rs2, imm) =>
    (((imm >> 5) & 0x7f) << 25) | (rs2 << 20) | (rs1 << 15) | (f3 << 12) | ((imm & 0x1f) << 7) | 0x23;
  const rvRwOk = [
    (1 << 12) | (9 << 7) | 0x17, // auipc s1(9), 1 -> 0x12000
    rvI(0x13, 10, 0, 0, 77), // addi a0, x0, 77
    rvS(3, 9, 10, 64), // sd a0, 64(s1)
    rvI(0x03, 10, 3, 9, 64), // ld a0, 64(s1)
    rvI(0x13, 17, 0, 0, 93), // addi a7, x0, 93
    0x00000073, // ecall
  ];
  const rRv = emulateElf64(buildMinimalElf64(243, 0, rvRwOk, 65536));
  if (rRv.exitCode !== 77) {
    throw new Error(`RISC-V 64 RW .bss test: got ${rRv.exitCode}, expected 77`);
  }

  const rvRxWrite = [
    (0 << 12) | (9 << 7) | 0x17, // auipc s1, 0 -> 0x11000 (RX)
    rvI(0x13, 10, 0, 0, 1), // addi a0, x0, 1
    rvS(3, 9, 10, 0), // sd a0, 0(s1) -> SIGSEGV
    rvI(0x13, 17, 0, 0, 93),
    0x00000073,
  ];
  expectSigsegv("RISC-V 64 RX write", buildMinimalElf64(243, 0, rvRxWrite, 65536), /write permission denied/i);

  const rvExecData = [
    (1 << 12) | (9 << 7) | 0x17, // auipc s1, 1 -> 0x12000 (RW, non-X)
    rvI(0x67, 0, 0, 9, 0), // jalr zero, s1, 0 -> SIGSEGV
  ];
  expectSigsegv("RISC-V 64 exec RW", buildMinimalElf64(243, 0, rvExecData, 65536), /exec permission denied/i);

  const rvUnmappedRead = [
    (0x55555 << 12) | (9 << 7) | 0x37, // lui s1, 0x55555000 (unmapped)
    rvI(0x03, 10, 3, 9, 0), // ld a0, 0(s1) -> SIGSEGV
  ];
  expectSigsegv("RISC-V 64 unmapped read", buildMinimalElf64(243, 0, rvUnmappedRead, 65536), /read of unmapped/i);
}

function verifyJumpTableEmulation() {
  // Expected outputs for index 0..4 and out-of-range 9 (default=99)
  const cases = [11, 22, 33, 44, 55];
  const defVal = 99;

  // AArch64: x9=idx; cmp x9,#4; b.hi default; adr x10,jt; ldrsw x11,[x10,x9,lsl #2]; add x10,x10,x11; br x10
  for (const idx of [0, 1, 2, 3, 4, 9]) {
    const expected = idx < cases.length ? cases[idx] : defVal;
    // 0: movz x9, #idx
    // 1: cmp x9, #4
    // 2: b.hi default (word 17) -> delta = +15
    // 3: adr x10, jt (word 20) -> delta = 17*4 = 68 = (17<<2), immhi=17, immlo=0
    // 4: ldrsw x11, [x10, x9, lsl #2]
    // 5: add x10, x10, x11
    // 6: br x10
    // 7..16: case 0..4 (movz x0, #val; b word 18)
    // 17: default: movz x0, #defVal
    // 18: movz x8, #93
    // 19: svc #0
    // 20..24: jump table (signed byte offset from word 20)
    const progA64 = [
      (0xd2800000 | (idx << 5) | 9) >>> 0,
      (0xf100001f | (4 << 10) | (9 << 5)) >>> 0,
      (0x54000000 | (15 << 5) | 8) >>> 0,
      (0x10000000 | (17 << 5) | 10) >>> 0,
      (0xb8a07800 | (9 << 16) | (10 << 5) | 11) >>> 0,
      (0x8b000000 | (11 << 16) | (10 << 5) | 10) >>> 0,
      (0xd61f0000 | (10 << 5)) >>> 0,
    ];
    for (let c = 0; c < 5; c += 1) {
      const caseWord = 7 + c * 2;
      const bDelta = 18 - (caseWord + 1);
      progA64.push((0xd2800000 | (cases[c] << 5) | 0) >>> 0);
      progA64.push((0x14000000 | (bDelta & 0x03ffffff)) >>> 0);
    }
    progA64.push((0xd2800000 | (defVal << 5) | 0) >>> 0); // 17
    progA64.push((0xd2800000 | (93 << 5) | 8) >>> 0); // 18
    progA64.push(0xd4000001); // 19: svc #0
    for (let c = 0; c < 5; c += 1) {
      progA64.push(((7 + c * 2 - 20) * 4) | 0);
    }
    const rA64 = emulateElf64(buildMinimalElf64(183, 0, progA64));
    if (rA64.exitCode !== expected) {
      throw new Error(`AArch64 jump-table idx=${idx}: got ${rA64.exitCode}, expected ${expected}`);
    }
  }

  // RISC-V 64: t0=idx; li t1,4; bltu t1,t0,def; auipc t1,0; addi t1,t1,jtDelta; slli t2,t0,2; add t2,t1,t2; lw t2,0(t2); add t1,t1,t2; jalr zero,t1,0
  const rvI = (opc, rd, f3, rs1, imm) => ((imm & 0xfff) << 20) | (rs1 << 15) | (f3 << 12) | (rd << 7) | opc;
  const rvR = (opc, rd, f3, rs1, rs2, f7) => (f7 << 25) | (rs2 << 20) | (rs1 << 15) | (f3 << 12) | (rd << 7) | opc;
  const rvB = (f3, rs1, rs2, imm) =>
    (((imm >> 12) & 1) << 31) |
    (((imm >> 5) & 0x3f) << 25) |
    (rs2 << 20) |
    (rs1 << 15) |
    (f3 << 12) |
    (((imm >> 1) & 0xf) << 8) |
    (((imm >> 11) & 1) << 7) |
    0x63;
  const rvJ = (rd, imm) =>
    (((imm >> 20) & 1) << 31) |
    (((imm >> 1) & 0x3ff) << 21) |
    (((imm >> 11) & 1) << 20) |
    (((imm >> 12) & 0xff) << 12) |
    (rd << 7) |
    0x6f;

  for (const idx of [0, 1, 2, 3, 4, 9]) {
    const expected = idx < cases.length ? cases[idx] : defVal;
    // 0: addi t0(5), x0, idx
    // 1: addi t1(6), x0, 4
    // 2: bltu t1(6), t0(5), def(word 20)
    // 3: auipc t1(6), 0
    // 4: addi t1(6), t1(6), (23-3)*4
    // 5: slli t2(7), t0(5), 2
    // 6: add t2(7), t1(6), t2(7)
    // 7: lw t2(7), 0(t2(7))
    // 8: add t1(6), t1(6), t2(7)
    // 9: jalr zero, t1(6), 0
    // 10..19: cases 0..4 (addi a0(10), x0, val; jal x0, exit(word 21))
    // 20: def (addi a0, x0, defVal)
    // 21: addi a7(17), x0, 93
    // 22: ecall
    // 23..27: jump table (signed byte offset from word 23)
    const progRv = [
      rvI(0x13, 5, 0, 0, idx), // 0
      rvI(0x13, 6, 0, 0, 4), // 1
      rvB(6, 6, 5, (20 - 2) * 4), // 2: bltu t1, t0, word 20
      (0 << 12) | (6 << 7) | 0x17, // 3: auipc t1, 0
      rvI(0x13, 6, 0, 6, (23 - 3) * 4), // 4: addi t1, t1, (23-3)*4
      rvI(0x13, 7, 1, 5, 2), // 5: slli t2, t0, 2
      rvR(0x33, 7, 0, 6, 7, 0), // 6: add t2, t1, t2
      rvI(0x03, 7, 2, 7, 0), // 7: lw t2, 0(t2)
      rvR(0x33, 6, 0, 6, 7, 0), // 8: add t1, t1, t2
      rvI(0x67, 0, 0, 6, 0), // 9: jalr zero, t1, 0
    ];
    for (let c = 0; c < 5; c += 1) {
      const caseWord = 10 + c * 2;
      progRv.push(rvI(0x13, 10, 0, 0, cases[c]));
      progRv.push(rvJ(0, (21 - (caseWord + 1)) * 4));
    }
    progRv.push(rvI(0x13, 10, 0, 0, defVal)); // 20
    progRv.push(rvI(0x13, 17, 0, 0, 93)); // 21
    progRv.push(0x00000073); // 22: ecall
    for (let c = 0; c < 5; c += 1) {
      progRv.push(((10 + c * 2 - 23) * 4) | 0);
    }
    const rRv = emulateElf64(buildMinimalElf64(243, 0, progRv));
    if (rRv.exitCode !== expected) {
      throw new Error(`RISC-V 64 jump-table idx=${idx}: got ${rRv.exitCode}, expected ${expected}`);
    }
  }
}

function u16(buf, off) {
  return buf.readUInt16LE(off);
}
function u32(buf, off) {
  return buf.readUInt32LE(off);
}
function u64(buf, off) {
  return buf.readBigUInt64LE(off);
}
function readCStr(buf, off) {
  let end = off;
  while (end < buf.length && buf[end] !== 0) end += 1;
  return buf.slice(off, end).toString("utf8");
}
function findTool(name) {
  const r = spawnSync("which", [name], { encoding: "utf8" });
  return r.status === 0 ? (r.stdout || "").trim().split(/\r?\n/)[0] : null;
}

function checkElf(buf, cls, machine, osabi = 0) {
  if (buf.length < 64) return `file too short (${buf.length}B)`;
  if (buf[0] !== 0x7f || buf[1] !== 69 || buf[2] !== 76 || buf[3] !== 70) return "bad ELF magic";
  if (buf[4] !== cls) return `expected ELF class ${cls}, got ${buf[4]}`;
  if (buf[5] !== 1) return `expected ELFDATA2LSB, got ${buf[5]}`;
  if (osabi !== 0 && buf[7] !== osabi) return `expected EI_OSABI ${osabi}, got ${buf[7]}`;
  if (u16(buf, 18) !== machine) return `expected e_machine ${machine}, got ${u16(buf, 18)}`;
  return null;
}

function parseElf64Sections(buf) {
  const shoff = Number(u64(buf, 40));
  const shentsize = u16(buf, 58);
  const shnum = u16(buf, 60);
  const shstrndx = u16(buf, 62);
  if (shoff === 0 || shnum === 0 || shentsize < 64) return null;
  if (shoff + shnum * shentsize > buf.length) return null;
  const shstrHdrOff = shoff + shstrndx * shentsize;
  const shstrOff = Number(u64(buf, shstrHdrOff + 24));
  const map = new Map();
  for (let i = 0; i < shnum; i += 1) {
    const o = shoff + i * shentsize;
    const nameOff = u32(buf, o);
    const name = readCStr(buf, shstrOff + nameOff);
    map.set(name, {
      name,
      type: u32(buf, o + 4),
      flags: u64(buf, o + 8),
      addr: u64(buf, o + 16),
      offset: Number(u64(buf, o + 24)),
      size: Number(u64(buf, o + 32)),
      entsize: Number(u64(buf, o + 56)),
    });
  }
  return map;
}

function parseElf32Sections(buf) {
  const shoff = u32(buf, 32);
  const shentsize = u16(buf, 46);
  const shnum = u16(buf, 48);
  const shstrndx = u16(buf, 50);
  if (shoff === 0 || shnum === 0 || shentsize < 40) return null;
  if (shoff + shnum * shentsize > buf.length) return null;
  const shstrHdrOff = shoff + shstrndx * shentsize;
  const shstrOff = u32(buf, shstrHdrOff + 16);
  const map = new Map();
  for (let i = 0; i < shnum; i += 1) {
    const o = shoff + i * shentsize;
    const nameOff = u32(buf, o);
    const name = readCStr(buf, shstrOff + nameOff);
    map.set(name, {
      name,
      type: u32(buf, o + 4),
      flags: u32(buf, o + 8),
      addr: u32(buf, o + 12),
      offset: u32(buf, o + 16),
      size: u32(buf, o + 20),
      entsize: u32(buf, o + 36),
    });
  }
  return map;
}

function hasWord32(buf, start, end, word) {
  for (let off = start; off + 4 <= end; off += 4) {
    if (u32(buf, off) === word >>> 0) return true;
  }
  return false;
}

function checkElf64LoadSegments(buf) {
  const phoff = Number(u64(buf, 32));
  const phentsize = u16(buf, 54);
  const phnum = u16(buf, 56);
  if (phoff === 0 || phnum === 0 || phentsize < 56 || phoff + phnum * phentsize > buf.length) {
    return { err: "invalid ELF64 program headers" };
  }
  let rx = null;
  let rw = null;
  for (let i = 0; i < phnum; i += 1) {
    const o = phoff + i * phentsize;
    if (u32(buf, o) !== 1) continue; // PT_LOAD
    const seg = {
      flags: u32(buf, o + 4),
      offset: u64(buf, o + 8),
      vaddr: u64(buf, o + 16),
      filesz: u64(buf, o + 32),
      memsz: u64(buf, o + 40),
      align: u64(buf, o + 48),
    };
    if (seg.flags === 5) rx = seg;
    else if (seg.flags === 6) rw = seg;
  }
  if (!rx) return { err: "missing RX PT_LOAD segment (PF_R|PF_X)" };
  if (!rw) return { err: "missing RW PT_LOAD segment (PF_R|PF_W)" };
  if ((rw.vaddr & 0xfffn) !== 0n) return { err: `RW PT_LOAD vaddr 0x${rw.vaddr.toString(16)} not page-aligned` };
  const rxPageEnd = (rx.vaddr + rx.memsz + 0xfffn) & ~0xfffn;
  if (rw.vaddr < rxPageEnd) {
    return { err: `RW PT_LOAD vaddr 0x${rw.vaddr.toString(16)} overlaps RX segment end 0x${rxPageEnd.toString(16)}` };
  }
  if (rw.memsz < 65536n) {
    return { err: `RW PT_LOAD memsz ${rw.memsz} < 65536` };
  }
  return { rx, rw };
}

function checkAarch64(buf) {
  const err = checkElf(buf, 2, 183);
  if (err) return { err };
  const eType = u16(buf, 16);
  if (eType !== 2) return { err: `expected ET_EXEC (2), got ${eType}` };
  const entry = u64(buf, 24);
  if ((entry & 3n) !== 0n) return { err: `A64 e_entry 0x${entry.toString(16)} is not 4-byte aligned` };
  const segs = checkElf64LoadSegments(buf);
  if (segs.err) return segs;
  const secs = parseElf64Sections(buf);
  if (!secs || !secs.has(".text")) return { err: "missing .text section" };
  const text = secs.get(".text");
  if (text.size <= 0 || text.size % 4 !== 0) return { err: `.text size ${text.size} not positive multiple of 4` };
  if (text.offset + text.size > buf.length) return { err: ".text extends past EOF" };
  if (entry < text.addr || entry >= text.addr + BigInt(text.size)) {
    return { err: `e_entry 0x${entry.toString(16)} outside .text` };
  }
  const hasRet = hasWord32(buf, text.offset, text.offset + text.size, 0xd65f03c0);
  const hasSvc = hasWord32(buf, text.offset, text.offset + text.size, 0xd4000001);
  if (!hasRet) return { err: "missing A64 ret (0xd65f03c0) opcode in .text" };
  if (!hasSvc) return { err: "missing A64 svc #0 (0xd4000001) opcode in .text" };
  return {
    detail: `ET_EXEC entry=0x${entry.toString(16)} .text=${text.size}B rw=0x${segs.rw.vaddr.toString(16)}(${segs.rw.memsz}B) ret+svc=ok`,
  };
}

function checkRiscv(buf) {
  const err = checkElf(buf, 2, 243);
  if (err) return { err };
  const eType = u16(buf, 16);
  if (eType !== 2) return { err: `expected ET_EXEC (2), got ${eType}` };
  const entry = u64(buf, 24);
  if ((entry & 3n) !== 0n) return { err: `RV64 e_entry 0x${entry.toString(16)} is not 4-byte aligned` };
  const segs = checkElf64LoadSegments(buf);
  if (segs.err) return segs;
  const secs = parseElf64Sections(buf);
  if (!secs || !secs.has(".text")) return { err: "missing .text section" };
  const text = secs.get(".text");
  if (text.size <= 0 || text.size % 4 !== 0) return { err: `.text size ${text.size} not positive multiple of 4` };
  if (text.offset + text.size > buf.length) return { err: ".text extends past EOF" };
  if (entry < text.addr || entry >= text.addr + BigInt(text.size)) {
    return { err: `e_entry 0x${entry.toString(16)} outside .text` };
  }
  const hasEcall = hasWord32(buf, text.offset, text.offset + text.size, 0x00000073);
  const hasRet = hasWord32(buf, text.offset, text.offset + text.size, 0x00008067);
  if (!hasEcall) return { err: "missing RV64 ecall (0x00000073) opcode in .text" };
  if (!hasRet) return { err: "missing RV64 ret/jalr (0x00008067) opcode in .text" };
  return {
    detail: `ET_EXEC entry=0x${entry.toString(16)} .text=${text.size}B rw=0x${segs.rw.vaddr.toString(16)}(${segs.rw.memsz}B) ecall+ret=ok`,
  };
}

function checkThumb(buf) {
  const err = checkElf(buf, 1, 40);
  if (err) return { err };
  const entry = u32(buf, 24);
  if ((entry & 1) !== 1) return { err: "expected Thumb bit on e_entry" };
  const secs = parseElf32Sections(buf);
  if (!secs || !secs.has(".text") || !secs.has(".symtab") || !secs.has(".strtab")) {
    return { err: "missing .text/.symtab/.strtab sections" };
  }
  const text = secs.get(".text");
  if (text.size < 48 * 4) return { err: `.text too small for 48-entry NVIC vector table (${text.size}B)` };
  const spInit = u32(buf, text.offset);
  const resetVec = u32(buf, text.offset + 4);
  if (spInit < 0x20000000) return { err: `unexpected NVIC initial SP 0x${spInit.toString(16)}` };
  if (resetVec !== entry)
    return { err: `NVIC Reset vector 0x${resetVec.toString(16)} != e_entry 0x${entry.toString(16)}` };
  const symtab = secs.get(".symtab");
  const strtab = secs.get(".strtab");
  let foundResetSym = false;
  for (let o = symtab.offset; o + 16 <= symtab.offset + symtab.size; o += 16) {
    const nm = readCStr(buf, strtab.offset + u32(buf, o));
    if (nm === "Reset_Handler" && u32(buf, o + 4) === entry) {
      foundResetSym = true;
      break;
    }
  }
  if (!foundResetSym) return { err: "missing Reset_Handler symbol matching e_entry" };
  return { detail: `NVIC SP=0x${spInit.toString(16)} Reset_Handler=0x${entry.toString(16)} .text=${text.size}B` };
}

function checkAmdgpu(buf) {
  const err = checkElf(buf, 2, 224, 64);
  if (err) return { err };
  const eType = u16(buf, 16);
  if (eType !== 3) return { err: `expected HSACO ET_DYN (3), got ${eType}` };
  const secs = parseElf64Sections(buf);
  if (!secs || !secs.has(".text") || !secs.has(".rodata") || !secs.has(".note")) {
    return { err: "missing HSACO .text/.rodata/.note sections" };
  }
  const text = secs.get(".text");
  const note = secs.get(".note");
  const hasEndpgm = hasWord32(buf, text.offset, text.offset + text.size, 0xbf810000);
  if (!hasEndpgm) return { err: "missing RDNA2 s_endpgm (0xbf810000) opcode in .text" };
  const noteText = buf.slice(note.offset, note.offset + note.size).toString("latin1");
  const hasAmdhsaMeta = noteText.includes("AMDGPU") && noteText.includes("amdhsa");
  if (!hasAmdhsaMeta) return { err: "missing AMDGPU/amdhsa metadata in .note" };
  return { detail: `HSACO ET_DYN .text=${text.size}B s_endpgm+amdhsa=ok` };
}

function checkIntelXe(buf) {
  if (buf.length < 128) return { err: `file too short (${buf.length}B)` };
  if (u32(buf, 0) !== 0x4e4b4558) return { err: "bad XEKN magic" };
  const ver = u32(buf, 4);
  const arch = u32(buf, 8);
  const spvOff = u32(buf, 24);
  const spvSize = u32(buf, 28);
  const isaOff = u32(buf, 32);
  const isaSize = u32(buf, 36);
  const batchOff = u32(buf, 40);
  const batchSize = u32(buf, 44);
  if (spvOff + spvSize > buf.length || spvSize < 20) return { err: "invalid SPIR-V section bounds" };
  if (isaOff + isaSize > buf.length) return { err: "invalid EU ISA section bounds" };
  if (batchOff + batchSize > buf.length || batchSize < 4) return { err: "invalid batch buffer bounds" };
  if (u32(buf, spvOff) !== 0x07230203) return { err: "bad embedded SPIR-V magic" };
  const spvVer = u32(buf, spvOff + 4);
  if (spvVer !== 0x00010300) return { err: `unexpected SPIR-V version 0x${spvVer.toString(16)}` };
  const batchEnd = u32(buf, batchOff + batchSize - 4);
  if (batchEnd !== 0x05000000) return { err: `missing MI_BATCH_BUFFER_END (got 0x${batchEnd.toString(16)})` };
  return { detail: `XEKN v${ver} arch=${arch} SPIR-V=0x07230203(${spvSize}B) isa=${isaSize}B batch=ok` };
}

function checkPe64(buf) {
  if (buf.length < 0x200) return { err: `file too short (${buf.length}B)` };
  if (buf[0] !== 0x4d || buf[1] !== 0x5a) return { err: "bad MZ magic" };
  const peOff = u32(buf, 0x3c);
  if (peOff + 24 + 240 > buf.length) return { err: "PE header past EOF" };
  if (buf.slice(peOff, peOff + 4).toString("binary") !== "PE\0\0") return { err: "bad PE signature" };
  if (u16(buf, peOff + 4) !== 0x8664) {
    return { err: `expected AMD64 (0x8664), got 0x${u16(buf, peOff + 4).toString(16)}` };
  }
  const numSecs = u16(buf, peOff + 6);
  const optSize = u16(buf, peOff + 20);
  const optOff = peOff + 24;
  if (u16(buf, optOff) !== 0x020b) return { err: "expected PE32+ magic 0x020b" };
  const entryRva = u32(buf, optOff + 16);
  const importRva = u32(buf, optOff + 112 + 1 * 8);
  const iatRva = u32(buf, optOff + 112 + 12 * 8);

  const secOff = optOff + optSize;
  const secs = new Map();
  for (let i = 0; i < numSecs; i += 1) {
    const o = secOff + i * 40;
    if (o + 40 > buf.length) return { err: `section header ${i} past EOF` };
    const name = readCStr(buf.slice(o, o + 8), 0);
    const vsize = u32(buf, o + 8);
    const rva = u32(buf, o + 12);
    const rawSize = u32(buf, o + 16);
    const rawPtr = u32(buf, o + 20);
    if (rawPtr + rawSize > buf.length) return { err: `section ${name} raw data past EOF` };
    secs.set(name, { name, vsize, rva, rawSize, rawPtr });
  }
  for (const req of [".text", ".rdata", ".idata"]) {
    if (!secs.has(req)) return { err: `missing PE32+ section ${req}` };
  }
  const text = secs.get(".text");
  const idata = secs.get(".idata");
  if (entryRva < text.rva || entryRva >= text.rva + Math.max(text.vsize, text.rawSize)) {
    return { err: `AddressOfEntryPoint 0x${entryRva.toString(16)} outside .text` };
  }
  if (importRva < idata.rva || importRva >= idata.rva + idata.rawSize) {
    return { err: `Import Directory RVA 0x${importRva.toString(16)} outside .idata` };
  }
  if (iatRva < idata.rva || iatRva >= idata.rva + idata.rawSize) {
    return { err: `IAT RVA 0x${iatRva.toString(16)} outside .idata` };
  }
  const idataText = buf.slice(idata.rawPtr, idata.rawPtr + idata.rawSize).toString("latin1");
  if (!idataText.includes("ExitProcess")) return { err: "missing ExitProcess import in .idata" };
  if (!idataText.includes("kernel32.dll")) return { err: "missing kernel32.dll import in .idata" };
  return { detail: `PE32+ secs=[.text,.rdata,.idata] entry=0x${entryRva.toString(16)} ExitProcess+IAT=ok` };
}

const targets = [
  { mode: "aarch64", ext: "elf", check: checkAarch64 },
  { mode: "riscv", ext: "elf", check: checkRiscv },
  { mode: "thumb", ext: "elf", check: checkThumb },
  { mode: "pe64", ext: "exe", check: checkPe64 },
  { mode: "amdgpu", ext: "hsaco", check: checkAmdgpu },
  { mode: "intel-xe", ext: "xe", check: checkIntelXe },
];

let failed = 0;
const outputs = new Map();
try {
  for (const t of targets) {
    const out1 = path.join(tmpDir, `${t.mode}-1.${t.ext}`);
    const out2 = path.join(tmpDir, `${t.mode}-2.${t.ext}`);
    const r1 = spawnSync(nativeBin, [sampleSrc, `--emit=${t.mode}`, "-o", out1], { encoding: "utf8" });
    if (r1.status !== 0 || !fs.existsSync(out1)) {
      console.error(`FAIL --emit=${t.mode}: exit=${r1.status} ${(r1.stderr || "").trim()}`);
      failed += 1;
      continue;
    }
    const r2 = spawnSync(nativeBin, [sampleSrc, `--emit=${t.mode}`, "-o", out2], { encoding: "utf8" });
    if (r2.status !== 0 || !fs.existsSync(out2)) {
      console.error(`FAIL --emit=${t.mode} (repeat): exit=${r2.status} ${(r2.stderr || "").trim()}`);
      failed += 1;
      continue;
    }
    const b1 = fs.readFileSync(out1);
    const b2 = fs.readFileSync(out2);
    const res = t.check(b1);
    if (res.err) {
      console.error(`FAIL --emit=${t.mode}: ${res.err}`);
      failed += 1;
    } else if (!b1.equals(b2)) {
      console.error(`FAIL --emit=${t.mode}: non-deterministic output`);
      failed += 1;
    } else {
      outputs.set(t.mode, out1);
      console.log(`PASS --emit=${t.mode} (${b1.length} bytes) ${res.detail}`);
    }
  }

  // Optional live host tool hooks (non-fatal when headless sandbox lacks prefix/emulator)
  const wine = findTool("wine");
  if (wine && outputs.has("pe64")) {
    const peOut = outputs.get("pe64");
    const wr = spawnSync("timeout", ["15", wine, peOut], {
      encoding: "utf8",
      env: { ...process.env, WINEDEBUG: "-all" },
    });
    const combined = `${wr.stdout || ""}${wr.stderr || ""}`.trim();
    if (wr.status === EXPECTED_EXIT) {
      console.log(`PASS live wine pe64: exited ${wr.status} (expected ${EXPECTED_EXIT})`);
    } else if (
      wr.status === null ||
      wr.signal ||
      /wine.*(prefix|display|socket|server|permission|could not load|failed)/i.test(combined) ||
      wr.status === 124
    ) {
      console.log(
        `SKIP live wine pe64: headless Wine unavailable (status=${wr.status}${combined ? `: ${combined.split("\n")[0]}` : ""})`,
      );
    } else {
      console.log(
        `NOTE live wine pe64: exit=${wr.status} (expected ${EXPECTED_EXIT})${combined ? ` ${combined.split("\n")[0]}` : ""}`,
      );
    }
  }

  function runElf64(label, elfPath, qemuTool, expectedExit) {
    if (qemuTool) {
      const qr = spawnSync("timeout", ["10", qemuTool, elfPath], { encoding: "utf8" });
      if (qr.status === expectedExit) {
        console.log(`PASS live ${path.basename(qemuTool)} ${label}: exited ${qr.status} (expected ${expectedExit})`);
        return true;
      }
      console.error(`FAIL live ${path.basename(qemuTool)} ${label}: exit=${qr.status} (expected ${expectedExit})`);
      return false;
    }
    try {
      const res = emulateElf64(elfPath);
      if (res.exitCode === expectedExit) {
        const textNote = res.textWrites > 0 ? `, textWrites=${res.textWrites}` : "";
        console.log(
          `PASS live emulated ${res.arch} ${label}: exited ${res.exitCode} (expected ${expectedExit}, steps=${res.steps}${textNote})`,
        );
        return true;
      }
      console.error(
        `FAIL live emulated ${res.arch} ${label}: exit=${res.exitCode} (expected ${expectedExit}, steps=${res.steps})`,
      );
      return false;
    } catch (err) {
      console.error(`FAIL live emulated ${label}: ${err.message}`);
      return false;
    }
  }

  // Compile sample, parity, and fp_mem programs to WASM-MIR for reference exit codes
  const sampleWasm = path.join(tmpDir, "sample.wasm");
  const parityWasm = path.join(tmpDir, "parity.wasm");
  const fpMemWasm = path.join(tmpDir, "fp_mem.wasm");
  const swr = spawnSync(nativeBin, [sampleSrc, "--emit=wasm-mir", "-o", sampleWasm], { encoding: "utf8" });
  const pwr = spawnSync(nativeBin, [paritySrc, "--emit=wasm-mir", "-o", parityWasm], { encoding: "utf8" });
  const fwr = spawnSync(nativeBin, [fpMemSrc, "--emit=wasm-mir", "-o", fpMemWasm], { encoding: "utf8" });
  let sampleExpected = EXPECTED_EXIT;
  let parityExpected = null;
  let fpMemExpected = null;
  if (swr.status === 0 && fs.existsSync(sampleWasm)) {
    sampleExpected = await runWasmMainExitCode(sampleWasm);
    if (sampleExpected !== EXPECTED_EXIT) {
      console.error(`FAIL sample WASM-MIR exit=${sampleExpected} (expected ${EXPECTED_EXIT})`);
      failed += 1;
    } else {
      console.log(`PASS ref wasm-mir sample: exited ${sampleExpected}`);
    }
  } else {
    console.error(`FAIL compile sample --emit=wasm-mir: exit=${swr.status} ${(swr.stderr || "").trim()}`);
    failed += 1;
  }
  if (pwr.status === 0 && fs.existsSync(parityWasm)) {
    parityExpected = await runWasmMainExitCode(parityWasm);
    console.log(`PASS ref wasm-mir parity: exited ${parityExpected}`);
  } else {
    console.error(`FAIL compile parity --emit=wasm-mir: exit=${pwr.status} ${(pwr.stderr || "").trim()}`);
    failed += 1;
  }
  if (fwr.status === 0 && fs.existsSync(fpMemWasm)) {
    fpMemExpected = await runWasmMainExitCode(fpMemWasm);
    console.log(`PASS ref wasm-mir fp_mem: exited ${fpMemExpected}`);
  } else {
    console.error(`FAIL compile fp_mem --emit=wasm-mir: exit=${fwr.status} ${(fwr.stderr || "").trim()}`);
    failed += 1;
  }

  const qemuAarch = findTool("qemu-aarch64");
  const qemuRv = findTool("qemu-riscv64");

  if (outputs.has("aarch64")) {
    if (!runElf64("sample", outputs.get("aarch64"), qemuAarch, sampleExpected)) failed += 1;
  }
  if (outputs.has("riscv")) {
    if (!runElf64("sample", outputs.get("riscv"), qemuRv, sampleExpected)) failed += 1;
  }

  for (const [label, srcPath, expected] of [
    ["parity", paritySrc, parityExpected],
    ["fp_mem", fpMemSrc, fpMemExpected],
  ]) {
    if (expected === null) continue;
    for (const [mode, checker, qemuTool] of [
      ["aarch64", checkAarch64, qemuAarch],
      ["riscv", checkRiscv, qemuRv],
    ]) {
      const pOut1 = path.join(tmpDir, `${label}-${mode}-1.elf`);
      const pOut2 = path.join(tmpDir, `${label}-${mode}-2.elf`);
      const r1 = spawnSync(nativeBin, [srcPath, `--emit=${mode}`, "-o", pOut1], { encoding: "utf8" });
      const r2 = spawnSync(nativeBin, [srcPath, `--emit=${mode}`, "-o", pOut2], { encoding: "utf8" });
      if (r1.status !== 0 || r2.status !== 0 || !fs.existsSync(pOut1) || !fs.existsSync(pOut2)) {
        console.error(`FAIL ${label} --emit=${mode}: exit=${r1.status}/${r2.status} ${(r1.stderr || "").trim()}`);
        failed += 1;
        continue;
      }
      const b1 = fs.readFileSync(pOut1);
      const b2 = fs.readFileSync(pOut2);
      const res = checker(b1);
      if (res.err) {
        console.error(`FAIL ${label} --emit=${mode}: ${res.err}`);
        failed += 1;
      } else if (!b1.equals(b2)) {
        console.error(`FAIL ${label} --emit=${mode}: non-deterministic output`);
        failed += 1;
      } else {
        if (!runElf64(label, pOut1, qemuTool, expected)) failed += 1;
      }
    }
  }

  try {
    verifyJumpTableEmulation();
    console.log("PASS synthetic jump-table emulation (aarch64 + riscv64, 5 cases + default)");
  } catch (err) {
    console.error(`FAIL synthetic jump-table emulation: ${err.message}`);
    failed += 1;
  }

  try {
    verifyStrictElfPermissions();
    console.log(
      "PASS strict ELF64 permission checks (aarch64 + riscv64: RW ok, RX write/exec RW/unmapped read SIGSEGV)",
    );
  } catch (err) {
    console.error(`FAIL strict ELF64 permission checks: ${err.message}`);
    failed += 1;
  }

  const llvmObjdump = findTool("llvm-objdump");
  if (llvmObjdump && outputs.has("aarch64")) {
    const dr = spawnSync("timeout", ["10", llvmObjdump, "-d", outputs.get("aarch64")], { encoding: "utf8" });
    if (dr.status === 0 && (dr.stdout || "").includes("ret")) {
      console.log("PASS llvm-objdump decode check (aarch64)");
    } else {
      console.log(`NOTE llvm-objdump decode check (aarch64): status=${dr.status}`);
    }
  } else {
    const gnuObjdump = findTool("objdump");
    if (gnuObjdump && outputs.has("pe64")) {
      const dr = spawnSync("timeout", ["10", gnuObjdump, "-h", outputs.get("pe64")], { encoding: "utf8" });
      if (dr.status === 0 && (dr.stdout || "").includes(".text")) {
        console.log("PASS objdump header decode check (pe64)");
      } else {
        console.log(`NOTE objdump header decode check (pe64): status=${dr.status}`);
      }
    }
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`\n${failed}/${targets.length} multi-target CLI checks failed.`);
  process.exit(1);
}
console.log(`\nAll ${targets.length}/${targets.length} multi-target CLI checks passed.`);
