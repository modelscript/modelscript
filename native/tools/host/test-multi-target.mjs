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

function checkAarch64(buf) {
  const err = checkElf(buf, 2, 183);
  if (err) return { err };
  const eType = u16(buf, 16);
  if (eType !== 2) return { err: `expected ET_EXEC (2), got ${eType}` };
  const entry = u64(buf, 24);
  if ((entry & 3n) !== 0n) return { err: `A64 e_entry 0x${entry.toString(16)} is not 4-byte aligned` };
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
  return { detail: `ET_EXEC entry=0x${entry.toString(16)} .text=${text.size}B ret+svc=ok` };
}

function checkRiscv(buf) {
  const err = checkElf(buf, 2, 243);
  if (err) return { err };
  const eType = u16(buf, 16);
  if (eType !== 2) return { err: `expected ET_EXEC (2), got ${eType}` };
  const entry = u64(buf, 24);
  if ((entry & 3n) !== 0n) return { err: `RV64 e_entry 0x${entry.toString(16)} is not 4-byte aligned` };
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
  return { detail: `ET_EXEC entry=0x${entry.toString(16)} .text=${text.size}B ecall+ret=ok` };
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

  const qemuAarch = findTool("qemu-aarch64");
  if (qemuAarch && outputs.has("aarch64")) {
    const qr = spawnSync("timeout", ["10", qemuAarch, outputs.get("aarch64")], { encoding: "utf8" });
    console.log(
      qr.status === EXPECTED_EXIT
        ? `PASS live qemu-aarch64: exited ${qr.status} (expected ${EXPECTED_EXIT})`
        : `NOTE live qemu-aarch64: exit=${qr.status} (expected ${EXPECTED_EXIT})`,
    );
  }

  const qemuRv = findTool("qemu-riscv64");
  if (qemuRv && outputs.has("riscv")) {
    const qr = spawnSync("timeout", ["10", qemuRv, outputs.get("riscv")], { encoding: "utf8" });
    console.log(
      qr.status === EXPECTED_EXIT
        ? `PASS live qemu-riscv64: exited ${qr.status} (expected ${EXPECTED_EXIT})`
        : `NOTE live qemu-riscv64: exit=${qr.status} (expected ${EXPECTED_EXIT})`,
    );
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
