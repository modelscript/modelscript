#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// MSF1 Fat Binary Builder, Inspector, & Live WGSL Dispatcher.
// Format: [u32 "MSF1"][u32 sectionCount] ([u32 target][u32 offset][u32 byteLen])* [4B-aligned payloads...]

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const FATBIN_MAGIC = 0x3146534d; // "MSF1" LE
export const TARGET_WASM = 0;
export const TARGET_WGSL = 1;
export const TARGET_SPIRV = 2;
export const TARGET_AMDGPU = 3;
export const TARGET_INTEL_XE = 4;

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist/msx.wasm");
const runGpu = path.join(pkgDir, "host/run-gpu.mjs");

function ensureBackendWasm(backendMs, outWasm) {
  if (!fs.existsSync(outWasm)) {
    execFileSync("node", [runWasm, msxWasm, backendMs, "-o", outWasm], { cwd: pkgDir });
  }
}

export function packFatBinary(sections) {
  const headerLen = 8 + sections.length * 12;
  let total = headerLen;
  const alignedOffsets = [];
  for (const sec of sections) {
    const pad = (4 - (total & 3)) & 3;
    total += pad;
    alignedOffsets.push(total);
    total += sec.data.length;
  }
  const out = Buffer.alloc(total);
  out.writeUInt32LE(FATBIN_MAGIC, 0);
  out.writeUInt32LE(sections.length, 4);
  for (let i = 0; i < sections.length; i++) {
    const off = 8 + i * 12;
    out.writeUInt32LE(sections[i].target, off);
    out.writeUInt32LE(alignedOffsets[i], off + 4);
    out.writeUInt32LE(sections[i].data.length, off + 8);
    Buffer.from(sections[i].data).copy(out, alignedOffsets[i]);
  }
  return out;
}

export function inspectFatBinary(fatBuf) {
  const buf = Buffer.isBuffer(fatBuf) ? fatBuf : fs.readFileSync(fatBuf);
  if (buf.length < 8) throw new Error("MSF1 buffer too short");
  const magic = buf.readUInt32LE(0);
  if (magic !== FATBIN_MAGIC) throw new Error(`Invalid MSF1 magic: 0x${magic.toString(16)}`);
  const count = buf.readUInt32LE(4);
  const sections = [];
  for (let i = 0; i < count; i++) {
    const off = 8 + i * 12;
    const target = buf.readUInt32LE(off);
    const offset = buf.readUInt32LE(off + 4);
    const byteLen = buf.readUInt32LE(off + 8);
    sections.push({ target, offset, byteLen, data: buf.subarray(offset, offset + byteLen) });
  }
  return { magic, count, sections };
}

export function buildFatBinary(srcPath, outFatPath, opts = {}) {
  const absSrc = path.resolve(srcPath);
  const absOut = path.resolve(outFatPath);
  const tmpDir = path.join(pkgDir, "dist");
  const stamp = `${process.pid}_${Date.now()}`;
  const tmpWasm = path.join(tmpDir, `tmp_fb_${stamp}.wasm`);
  const tmpWgsl = path.join(tmpDir, `tmp_fb_${stamp}.wgsl`);
  const tmpSpv = path.join(tmpDir, `tmp_fb_${stamp}.spv`);
  const wgslBackend = path.join(pkgDir, "dist/arch_wgsl.wasm");
  const spvBackend = path.join(pkgDir, "dist/arch_spirv.wasm");
  const amdBackend = path.join(pkgDir, "dist/arch_amdgpu.wasm");
  const xeBackend = path.join(pkgDir, "dist/arch_intel_xe.wasm");
  const tmpAmd = path.join(tmpDir, `tmp_fb_${stamp}.hsaco`);
  const tmpXe = path.join(tmpDir, `tmp_fb_${stamp}.xe`);

  const sections = [];
  try {
    execFileSync("node", [runWasm, msxWasm, absSrc, "-o", tmpWasm], { cwd: pkgDir });
    sections.push({ target: TARGET_WASM, data: fs.readFileSync(tmpWasm) });

    ensureBackendWasm("backends/wgsl/wgsl.ms", wgslBackend);
    execFileSync("node", [runWasm, wgslBackend, absSrc, "-o", tmpWgsl], { cwd: pkgDir });
    sections.push({ target: TARGET_WGSL, data: fs.readFileSync(tmpWgsl) });

    ensureBackendWasm("backends/spirv/spirv.ms", spvBackend);
    execFileSync("node", [runWasm, spvBackend, absSrc, "-o", tmpSpv], { cwd: pkgDir });
    sections.push({ target: TARGET_SPIRV, data: fs.readFileSync(tmpSpv) });

    if (opts.includeAmdgpu) {
      ensureBackendWasm("backends/amdgpu/amdgpu.ms", amdBackend);
      execFileSync("node", [runWasm, amdBackend, absSrc, "-o", tmpAmd], { cwd: pkgDir });
      sections.push({ target: TARGET_AMDGPU, data: fs.readFileSync(tmpAmd) });
    }
    if (opts.includeIntelXe) {
      ensureBackendWasm("backends/intel_xe/intel_xe.ms", xeBackend);
      execFileSync("node", [runWasm, xeBackend, absSrc, "-o", tmpXe], { cwd: pkgDir });
      sections.push({ target: TARGET_INTEL_XE, data: fs.readFileSync(tmpXe) });
    }

    const packed = packFatBinary(sections);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, packed);
    return packed;
  } finally {
    for (const f of [tmpWasm, tmpWgsl, tmpSpv, tmpAmd, tmpXe]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
}

export function runFatBinaryWgsl(fatPath, opts = {}) {
  const info = inspectFatBinary(fatPath);
  const wgslSec = info.sections.find((s) => s.target === TARGET_WGSL);
  if (!wgslSec) throw new Error("MSF1 fat binary contains no WGSL section");
  const tmpWgsl = path.join(pkgDir, `dist/tmp_fb_run_${process.pid}_${Date.now()}.wgsl`);
  fs.writeFileSync(tmpWgsl, wgslSec.data);
  try {
    const cliArgs = [runGpu, tmpWgsl, `--workgroups=${opts.workgroups ?? 1}`];
    if (opts.wgSize != null) cliArgs.push(`--wg-size=${opts.wgSize}`);
    if (opts.buffers != null) cliArgs.push(`--in=${JSON.stringify(opts.buffers)}`);
    const out = execFileSync("node", cliArgs, { cwd: pkgDir, encoding: "utf8" });
    return JSON.parse(out);
  } finally {
    if (fs.existsSync(tmpWgsl)) fs.unlinkSync(tmpWgsl);
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.length < 1) {
    console.error("Usage: node host/gpu-fatbin.mjs <kernel.ms> -o <out.msf> [--amdgpu] [--intel-xe] [--run-wgsl]");
    process.exit(1);
  }
  const src = args[0];
  let out = null;
  let includeAmdgpu = false;
  let includeIntelXe = false;
  let doRunWgsl = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "-o" && i + 1 < args.length) {
      out = args[++i];
    } else if (args[i] === "--amdgpu") includeAmdgpu = true;
    else if (args[i] === "--intel-xe") includeIntelXe = true;
    else if (args[i] === "--run-wgsl") doRunWgsl = true;
  }
  if (!out) out = src.replace(/\.ms$/, ".msf");
  buildFatBinary(src, out, { includeAmdgpu, includeIntelXe });
  const info = inspectFatBinary(out);
  const summary = {
    out: path.resolve(out),
    sections: info.sections.map((s) => ({ target: s.target, offset: s.offset, byteLen: s.byteLen })),
  };
  if (doRunWgsl) summary.wgslRun = runFatBinaryWgsl(out);
  process.stdout.write(JSON.stringify(summary) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
