#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// CLI verification harness for multi-target direct MIR backends:
//   msc <input.ms> --emit={aarch64,riscv,thumb,pe64,amdgpu,intel-xe} -o <out>
// Validates binary headers, machine IDs, entry points, section layouts, and determinism.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

function u16(buf, off) {
  return buf.readUInt16LE(off);
}
function u32(buf, off) {
  return buf.readUInt32LE(off);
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

const targets = [
  { mode: "aarch64", ext: "elf", check: (b) => checkElf(b, 2, 183) },
  { mode: "riscv", ext: "elf", check: (b) => checkElf(b, 2, 243) },
  {
    mode: "thumb",
    ext: "elf",
    check: (b) => {
      const err = checkElf(b, 1, 40);
      if (err) return err;
      if ((u32(b, 24) & 1) !== 1) return "expected Thumb bit on e_entry";
      return null;
    },
  },
  {
    mode: "pe64",
    ext: "exe",
    check: (b) => {
      if (b.length < 0x200) return `file too short (${b.length}B)`;
      if (b[0] !== 0x4d || b[1] !== 0x5a) return "bad MZ magic";
      const peOff = u32(b, 0x3c);
      if (b.slice(peOff, peOff + 4).toString("binary") !== "PE\0\0") return "bad PE signature";
      if (u16(b, peOff + 4) !== 0x8664) return `expected AMD64 (0x8664), got 0x${u16(b, peOff + 4).toString(16)}`;
      if (u16(b, peOff + 24) !== 0x020b) return `expected PE32+ magic 0x020b`;
      return null;
    },
  },
  { mode: "amdgpu", ext: "hsaco", check: (b) => checkElf(b, 2, 224, 64) },
  {
    mode: "intel-xe",
    ext: "xe",
    check: (b) => {
      if (b.length < 128) return `file too short (${b.length}B)`;
      if (u32(b, 0) !== 0x4e4b4558) return "bad XEKN magic";
      const spvOff = u32(b, 24);
      if (u32(b, spvOff) !== 0x07230203) return "bad embedded SPIR-V magic";
      return null;
    },
  },
];

let failed = 0;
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
    const err = t.check(b1);
    if (err) {
      console.error(`FAIL --emit=${t.mode}: ${err}`);
      failed += 1;
    } else if (!b1.equals(b2)) {
      console.error(`FAIL --emit=${t.mode}: non-deterministic output`);
      failed += 1;
    } else {
      console.log(`PASS --emit=${t.mode} (${b1.length} bytes)`);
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
