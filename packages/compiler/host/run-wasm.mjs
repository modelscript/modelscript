#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("Usage: run-wasm.mjs <module.wasm> [args...]");
  process.exit(1);
}

const wasmPath = path.resolve(args[0]);
const cliArgs = args.slice(1);
const wasmBytes = fs.readFileSync(wasmPath);

let wasmMemory = null;

function readUtf8(ptr, len) {
  const bytes = new Uint8Array(wasmMemory.buffer, ptr >>> 0, len >>> 0);
  return Buffer.from(bytes).toString("utf8");
}

function writeBytes(ptr, buf, maxLen) {
  const n = Math.min(buf.length, maxLen >>> 0);
  const view = new Uint8Array(wasmMemory.buffer, ptr >>> 0, n);
  view.set(buf.subarray(0, n));
  return n;
}

const imports = {
  env: {
    host_print(ptr, len) {
      process.stdout.write(readUtf8(ptr, len));
    },
    host_eprint(ptr, len) {
      process.stderr.write(readUtf8(ptr, len));
    },
    host_read_file(pathPtr, pathLen, outPtr, maxLen) {
      try {
        const filePath = readUtf8(pathPtr, pathLen);
        const data = fs.readFileSync(filePath);
        if (data.length > maxLen >>> 0) return -2;
        return writeBytes(outPtr, data, maxLen);
      } catch {
        return -1;
      }
    },
    host_write_file(pathPtr, pathLen, dataPtr, dataLen) {
      try {
        const filePath = readUtf8(pathPtr, pathLen);
        const bytes = new Uint8Array(wasmMemory.buffer, dataPtr >>> 0, dataLen >>> 0);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, bytes);
        return 0;
      } catch {
        return -1;
      }
    },
    host_arg_count() {
      return cliArgs.length;
    },
    host_arg_get(index, outPtr, maxLen) {
      if (index < 0 || index >= cliArgs.length) return -1;
      const buf = Buffer.from(cliArgs[index], "utf8");
      return writeBytes(outPtr, buf, maxLen);
    },
    host_exit(code) {
      process.exit(code | 0);
    },
    // AssemblyScript --runtime stub abort handler (ignored in stage2+)
    abort(msgPtr, filePtr, line, col) {
      console.error(`WASM abort at line ${line}:${col}`);
      process.exit(1);
    },
  },
};

const { instance } = await WebAssembly.instantiate(wasmBytes, imports);
wasmMemory = instance.exports.memory;
if (!wasmMemory) {
  console.error("WASM module must export 'memory'");
  process.exit(1);
}

const entry = instance.exports.main || instance.exports._start;
if (typeof entry !== "function") {
  console.error("WASM module must export 'main' or '_start'");
  process.exit(1);
}

const code = entry() | 0;
process.exit(code);
