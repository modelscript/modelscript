#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Patch full-grammar `TBLB` binary tables directly into a WASM module via pure-.ms `wasm_patcher.wasm`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = fs.existsSync(path.join(process.cwd(), "dist"))
  ? process.cwd()
  : path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
if (args.length < 2) {
  console.error("Usage: node host/patch-tblb.mjs <in.wasm> <out.wasm>");
  process.exit(1);
}

const inPath = path.resolve(pkgDir, args[0]);
const outPath = path.resolve(pkgDir, args[1]);
const gramPath = path.join(pkgDir, "dist", "ms_grammar.wasm");
const patcherPath = path.join(pkgDir, "dist", "wasm_patcher.wasm");

if (!fs.existsSync(patcherPath)) {
  execFileSync(
    "node",
    [
      path.join(pkgDir, "host", "run-wasm.mjs"),
      "dist/msx.wasm",
      "dsl/wasm-table-patcher.ms",
      "-o",
      "dist/wasm_patcher.wasm",
    ],
    {
      cwd: pkgDir,
      stdio: "inherit",
    },
  );
}

const baseEnv = {
  host_print() {},
  host_eprint() {},
  host_read_file() {
    return -1;
  },
  host_write_file() {
    return 0;
  },
  host_list_dir() {
    return 0;
  },
  host_exec() {
    return -1;
  },
  host_arg_count() {
    return 0;
  },
  host_arg_get() {
    return 0;
  },
  host_exit() {},
  host_thread_id() {
    return 0;
  },
  host_thread_spawn() {
    return -1;
  },
  host_http_post() {
    return -1;
  },
  host_time_ns() {
    return 0n;
  },
  host_sleep_ms() {},
};

const noopEnv = {
  env: new Proxy(baseEnv, {
    get(target, prop) {
      return prop in target ? target[prop] : () => 0;
    },
  }),
};

const gramMod = await WebAssembly.compile(fs.readFileSync(gramPath));
const gi = await WebAssembly.instantiate(gramMod, noopEnv);
const cap = 1048576;
const tPtr = gi.exports.language_allocBuf(cap);
const blobLen = gi.exports.language_emitTablesBlob(
  gi.exports.__ms_sym_ptr(),
  gi.exports.__ms_sym_count(),
  tPtr,
  cap,
  0,
);
if (blobLen <= 0) throw new Error(`language_emitTablesBlob failed: ${blobLen}`);
const blobBytes = Buffer.from(new Uint8Array(gi.exports.memory.buffer, tPtr, blobLen));

const framed = Buffer.allocUnsafe(4 + blobLen);
framed.writeUInt32LE(blobLen, 0);
blobBytes.copy(framed, 4);

const inWasm = fs.readFileSync(inPath);
const patchMod = await WebAssembly.compile(fs.readFileSync(patcherPath));
const pi = await WebAssembly.instantiate(patchMod, noopEnv);
const wp = pi.exports.patchWasmAlloc(inWasm.length + 16);
const bp = pi.exports.patchWasmAlloc(framed.length + 16);
const outSlot = pi.exports.patchWasmAlloc(8);
new Uint8Array(pi.exports.memory.buffer).set(inWasm, wp);
new Uint8Array(pi.exports.memory.buffer).set(framed, bp);

const baseOffset = 524284; // TBLB_LEN_ADDR; payload starts at 524288
const outLen = pi.exports.patchWasmRun(wp, inWasm.length, baseOffset, bp, framed.length, outSlot);
if (outLen <= 0) throw new Error(`patchWasmRun failed: ${outLen}`);
const outDataPtr = new DataView(pi.exports.memory.buffer).getUint32(outSlot, true);
const outWasm = Buffer.from(new Uint8Array(pi.exports.memory.buffer, outDataPtr, outLen));
fs.writeFileSync(outPath, outWasm);
