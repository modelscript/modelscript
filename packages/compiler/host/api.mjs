// SPDX-License-Identifier: AGPL-3.0-or-later
// Node.js programmatic API for @modelscript/compiler.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasmScript = path.join(pkgDir, "host", "run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist", "msx.wasm");

export function getModelScriptHome() {
  return process.env.MODELSCRIPT_HOME || path.join(os.homedir(), ".modelscript");
}

export function compileFile(inputPath, outPath, opts = {}) {
  const absIn = path.resolve(inputPath);
  const target = opts.target || "wasm";
  const cacheDir = path.join(getModelScriptHome(), "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const finalOut =
    outPath ||
    path.join(
      cacheDir,
      `${crypto
        .createHash("sha256")
        .update(absIn + ":" + target)
        .digest("hex")
        .slice(0, 16)}.wasm`,
    );
  execFileSync("node", [runWasmScript, msxWasm, absIn, "-o", finalOut], {
    stdio: opts.stdio || "pipe",
  });
  return finalOut;
}

export async function instantiateWasm(wasmInput, extraEnv = {}) {
  const bytes = typeof wasmInput === "string" ? fs.readFileSync(wasmInput) : wasmInput;
  let memory = null;
  const getMem = () => memory;

  const readUtf8 = (ptr, len) => {
    const m = getMem();
    if (!m) return "";
    return Buffer.from(new Uint8Array(m.buffer, ptr >>> 0, len >>> 0)).toString("utf8");
  };

  const writeBytes = (ptr, buf, maxLen) => {
    const m = getMem();
    if (!m) return 0;
    const n = Math.min(buf.length, maxLen >>> 0);
    new Uint8Array(m.buffer, ptr >>> 0, n).set(buf.subarray(0, n));
    return n;
  };

  const env = {
    host_print(ptr, len) {
      process.stdout.write(readUtf8(ptr, len));
    },
    host_eprint(ptr, len) {
      process.stderr.write(readUtf8(ptr, len));
    },
    host_read_file(pathPtr, pathLen, outPtr, maxLen) {
      try {
        const data = fs.readFileSync(readUtf8(pathPtr, pathLen));
        if (data.length > maxLen >>> 0) return -2;
        return writeBytes(outPtr, data, maxLen);
      } catch {
        return -1;
      }
    },
    host_write_file(pathPtr, pathLen, dataPtr, dataLen) {
      try {
        const filePath = readUtf8(pathPtr, pathLen);
        const bytesOut = new Uint8Array(getMem().buffer, dataPtr >>> 0, dataLen >>> 0);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, Buffer.from(bytesOut));
        return 0;
      } catch {
        return -1;
      }
    },
    host_arg_count: () => 0,
    host_arg_get: () => -1,
    host_exit(code) {
      process.exit(code | 0);
    },
    host_thread_id: () => 0,
    host_thread_spawn: () => -1,
    host_http_post: () => -1,
    dom_query: () => 0,
    dom_create_elem: () => 0,
    dom_create_text: () => 0,
    dom_set_attr() {},
    dom_append() {},
    dom_on() {},
    abort(_msg, _file, line, col) {
      throw new Error(`ModelScript WASM abort at ${line}:${col}`);
    },
    ...extraEnv,
  };

  const { instance } = await WebAssembly.instantiate(bytes, { env });
  if (instance.exports.memory instanceof WebAssembly.Memory) {
    memory = instance.exports.memory;
  }
  return { instance, exports: instance.exports, memory };
}
