// SPDX-License-Identifier: AGPL-3.0-or-later
// Programmatic JS/TS WASM host bridge for calling compiled ModelScript (.ms) stdlib & domain kernels.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasmScript = path.join(pkgDir, "host", "run-wasm.mjs");
const defaultMsxWasm = path.join(pkgDir, "dist", "msx.wasm");

function parseEnvMemoryImportLimits(bytes) {
  let off = 8;
  const readUleb = () => {
    let val = 0;
    let shift = 0;
    while (off < bytes.length) {
      const b = bytes[off++];
      val |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return val >>> 0;
  };
  const readStr = () => {
    const len = readUleb();
    const s = Buffer.from(bytes.subarray(off, off + len)).toString("utf8");
    off += len;
    return s;
  };
  while (off < bytes.length) {
    const secId = bytes[off++];
    const secLen = readUleb();
    const secEnd = off + secLen;
    if (secId === 2) {
      const count = readUleb();
      for (let i = 0; i < count; i++) {
        const modName = readStr();
        const impName = readStr();
        const kind = bytes[off++];
        if (kind === 0x00) {
          readUleb();
        } else if (kind === 0x01) {
          off++;
          const fl = readUleb();
          readUleb();
          if (fl & 1) readUleb();
        } else if (kind === 0x02) {
          const fl = readUleb();
          const initial = readUleb();
          const hasMax = (fl & 1) !== 0;
          const shared = (fl & 2) !== 0;
          const maximum = hasMax ? readUleb() : undefined;
          if (modName === "env" && impName === "memory") {
            return { initial, maximum, hasMax, shared };
          }
        } else if (kind === 0x03) {
          off += 2;
        } else {
          break;
        }
      }
      break;
    }
    off = secEnd;
  }
  return { initial: 32, maximum: 1024, hasMax: true, shared: false };
}

/**
 * Compile a ModelScript `.ms` module into a WebAssembly `.wasm` module using `dist/msx.wasm`.
 * Defaults to `--lib` mode so exported `export fn` kernels can be called without running `main`.
 */
export function compileMsModule(msPath, outWasmPath, opts = {}) {
  const absIn = path.resolve(msPath);
  if (!fs.existsSync(absIn)) {
    throw new Error(`ModelScript source not found: ${absIn}`);
  }
  const msxWasm = opts.msxWasm ? path.resolve(opts.msxWasm) : defaultMsxWasm;
  if (!fs.existsSync(msxWasm)) {
    throw new Error(`Compiler binary not found: ${msxWasm}. Run 'pnpm --filter @modelscript/compiler test' first.`);
  }

  const useLib = opts.lib !== false;
  const extraFlags = Array.isArray(opts.flags) ? opts.flags : [];
  let finalOut = outWasmPath ? path.resolve(outWasmPath) : null;
  if (!finalOut) {
    const cacheDir = opts.cacheDir ? path.resolve(opts.cacheDir) : path.join(os.tmpdir(), "modelscript-stdlib-bridge");
    const stat = fs.statSync(absIn);
    const key = crypto
      .createHash("sha256")
      .update(`${absIn}:${stat.mtimeMs}:${useLib ? "lib" : "bin"}:${extraFlags.join(",")}`)
      .digest("hex")
      .slice(0, 16);
    finalOut = path.join(cacheDir, `${path.basename(absIn, ".ms")}_${key}.wasm`);
  }

  fs.mkdirSync(path.dirname(finalOut), { recursive: true });
  const cliArgs = [runWasmScript, msxWasm, absIn, "-o", finalOut];
  if (useLib && !extraFlags.includes("--lib") && !extraFlags.includes("--no-start")) {
    cliArgs.push("--lib");
  }
  cliArgs.push(...extraFlags);

  execFileSync("node", cliArgs, { stdio: opts.stdio || "pipe" });
  return finalOut;
}

/**
 * Instantiate a compiled `.wasm` module with full `host_*` env imports and typed memory/slice helpers.
 */
export async function createStdlibBridge(wasmPathOrBytes, opts = {}) {
  let bytes;
  if (typeof wasmPathOrBytes === "string" || wasmPathOrBytes instanceof URL) {
    bytes = new Uint8Array(fs.readFileSync(wasmPathOrBytes));
  } else if (wasmPathOrBytes instanceof Uint8Array) {
    bytes = wasmPathOrBytes;
  } else if (wasmPathOrBytes instanceof ArrayBuffer) {
    bytes = new Uint8Array(wasmPathOrBytes);
  } else if (ArrayBuffer.isView(wasmPathOrBytes)) {
    bytes = new Uint8Array(wasmPathOrBytes.buffer, wasmPathOrBytes.byteOffset, wasmPathOrBytes.byteLength);
  } else {
    throw new TypeError("createStdlibBridge expected a file path, URL, Uint8Array, or ArrayBuffer");
  }

  const mod = await WebAssembly.compile(bytes);
  const modImports = WebAssembly.Module.imports(mod);
  const importsMemory = modImports.some((im) => im.module === "env" && im.name === "memory" && im.kind === "memory");
  const cliArgs = Array.isArray(opts.args) ? opts.args.map(String) : [];

  let memory = opts.memory || null;
  const getMem = () => {
    if (!memory) throw new Error("WASM memory is not initialized");
    return memory;
  };

  const readUtf8 = (ptr, len) => {
    const m = getMem();
    const u = ptr >>> 0;
    const n = len >>> 0;
    if (n === 0) return "";
    return Buffer.from(new Uint8Array(m.buffer, u, n)).toString("utf8");
  };

  const writeBytes = (ptr, data, maxLen = data.length) => {
    const m = getMem();
    const src = data instanceof Uint8Array ? data : new Uint8Array(data);
    const n = Math.min(src.length, maxLen >>> 0);
    new Uint8Array(m.buffer, ptr >>> 0, n).set(src.subarray(0, n));
    return n;
  };

  const writeUtf8 = (ptr, str, maxLen) => {
    const buf = Buffer.from(String(str), "utf8");
    const limit = maxLen === undefined ? buf.length : maxLen >>> 0;
    return writeBytes(ptr, buf, limit);
  };

  const env = {
    host_print(ptr, len) {
      const s = readUtf8(ptr, len);
      if (typeof opts.onPrint === "function") opts.onPrint(s);
      else process.stdout.write(s);
    },
    host_eprint(ptr, len) {
      const s = readUtf8(ptr, len);
      if (typeof opts.onEprint === "function") opts.onEprint(s);
      else process.stderr.write(s);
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
    host_arg_count() {
      return cliArgs.length;
    },
    host_arg_get(index, outPtr, maxLen) {
      if (index < 0 || index >= cliArgs.length) return -1;
      return writeUtf8(outPtr, cliArgs[index], maxLen);
    },
    host_exit(code) {
      const exitCode = code | 0;
      if (typeof opts.onExit === "function") {
        opts.onExit(exitCode);
      } else if (opts.throwOnExit) {
        throw new Error(`ModelScript WASM exited with code ${exitCode}`);
      } else {
        process.exit(exitCode);
      }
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
    abort(_msgPtr, _filePtr, line, col) {
      throw new Error(`ModelScript WASM abort at ${line}:${col}`);
    },
    ...(opts.env || {}),
  };

  if (importsMemory && !memory) {
    const lim = parseEnvMemoryImportLimits(bytes);
    const memOpts = {
      initial: lim.initial,
      shared: lim.shared,
    };
    if (lim.hasMax) memOpts.maximum = lim.maximum;
    else if (lim.shared) memOpts.maximum = Math.max(lim.initial, 1024);
    memory = new WebAssembly.Memory(memOpts);
    env.memory = memory;
  } else if (importsMemory && memory) {
    env.memory = memory;
  }

  const instance = await WebAssembly.instantiate(mod, { env });
  const exports = instance.exports;
  if (exports.memory instanceof WebAssembly.Memory) {
    memory = exports.memory;
  }
  if (!memory) {
    throw new Error("WASM module must export or import 'memory'");
  }

  let hostHeapPtr = 0;
  let hostHeapEnd = 0;
  let arenaInitialized = false;

  const initArena = (pages = 64) => {
    if (typeof exports.stdArenaInit === "function") {
      exports.stdArenaInit(pages | 0);
      arenaInitialized = true;
    } else if (typeof exports.arenaInit === "function") {
      exports.arenaInit(pages | 0);
      arenaInitialized = true;
    }
  };

  if (opts.initArena) {
    initArena(typeof opts.initArena === "number" ? opts.initArena : 64);
  }

  const alloc = (byteLen) => {
    const size = Math.max(0, byteLen | 0);
    if (typeof exports.stdAlloc === "function") {
      if (!arenaInitialized && typeof exports.stdArenaInit === "function") {
        initArena(typeof opts.initArena === "number" ? opts.initArena : 64);
      }
      return exports.stdAlloc(size) >>> 0;
    }
    if (typeof exports.alloc === "function") {
      return exports.alloc(size) >>> 0;
    }
    const aligned = (hostHeapPtr + 7) & ~7;
    if (hostHeapPtr === 0 || aligned + size > hostHeapEnd) {
      const pagesNeeded = Math.max(1, Math.ceil((size + 64) / 65536));
      const prevPages = memory.grow(pagesNeeded);
      if (prevPages < 0) throw new Error("Failed to grow WASM memory in stdlib bridge");
      hostHeapPtr = prevPages << 16;
      hostHeapEnd = (prevPages + pagesNeeded) << 16;
    }
    const ptr = (hostHeapPtr + 7) & ~7;
    hostHeapPtr = ptr + size;
    return ptr >>> 0;
  };

  const mark = () => {
    if (typeof exports.stdArenaMark === "function") return exports.stdArenaMark() >>> 0;
    if (typeof exports.arenaMark === "function") return exports.arenaMark() >>> 0;
    return hostHeapPtr >>> 0;
  };

  const reset = (m) => {
    if (typeof exports.stdArenaReset === "function") exports.stdArenaReset(m >>> 0);
    else if (typeof exports.arenaReset === "function") exports.arenaReset(m >>> 0);
    else hostHeapPtr = m >>> 0;
  };

  const u8 = () => new Uint8Array(memory.buffer);
  const i32 = () => new Int32Array(memory.buffer);
  const u32 = () => new Uint32Array(memory.buffer);
  const f64 = () => new Float64Array(memory.buffer);

  const readBytes = (ptr, len) => new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0).slice();

  const readI32 = (ptr, count) => new Int32Array(memory.buffer, ptr >>> 0, count >>> 0).slice();

  const writeI32 = (ptr, values) => {
    const view = new Int32Array(memory.buffer, ptr >>> 0, values.length);
    view.set(values);
    return values.length;
  };

  const readU32 = (ptr, count) => new Uint32Array(memory.buffer, ptr >>> 0, count >>> 0).slice();

  const writeU32 = (ptr, values) => {
    const view = new Uint32Array(memory.buffer, ptr >>> 0, values.length);
    view.set(values);
    return values.length;
  };

  const readF64 = (ptr, count) => new Float64Array(memory.buffer, ptr >>> 0, count >>> 0).slice();

  const writeF64 = (ptr, values) => {
    const view = new Float64Array(memory.buffer, ptr >>> 0, values.length);
    view.set(values);
    return values.length;
  };

  const allocUtf8 = (str) => {
    const buf = Buffer.from(String(str), "utf8");
    const ptr = alloc(buf.length + 1);
    const view = new Uint8Array(memory.buffer, ptr, buf.length + 1);
    view.set(buf);
    view[buf.length] = 0;
    return { ptr, len: buf.length };
  };

  const allocBytes = (data) => {
    const src = data instanceof Uint8Array ? data : new Uint8Array(data);
    const ptr = alloc(Math.max(1, src.length));
    new Uint8Array(memory.buffer, ptr, src.length).set(src);
    return { ptr, len: src.length };
  };

  const allocI32 = (values) => {
    const len = values.length;
    const ptr = alloc(Math.max(4, len * 4));
    writeI32(ptr, values);
    return { ptr, len };
  };

  const allocF64 = (values) => {
    const len = values.length;
    const ptr = alloc(Math.max(8, len * 8));
    writeF64(ptr, values);
    return { ptr, len };
  };

  const readStdBuf = (bufPtr) => {
    const p = bufPtr >>> 0;
    if (p === 0) return new Uint8Array(0);
    const dv = new DataView(memory.buffer);
    const dataPtr = dv.getUint32(p, true);
    const len = dv.getInt32(p + 4, true);
    if (dataPtr === 0 || len <= 0) return new Uint8Array(0);
    return new Uint8Array(memory.buffer, dataPtr, len).slice();
  };

  const readStdBufUtf8 = (bufPtr) => Buffer.from(readStdBuf(bufPtr)).toString("utf8");

  const call = (fnName, ...args) => {
    const fn = exports[fnName];
    if (typeof fn !== "function") {
      throw new Error(`Exported WASM function '${fnName}' not found`);
    }
    return fn(...args);
  };

  return {
    module: mod,
    instance,
    exports,
    memory,
    u8,
    i32,
    u32,
    f64,
    readUtf8,
    writeUtf8,
    readBytes,
    writeBytes,
    readI32,
    writeI32,
    readU32,
    writeU32,
    readF64,
    writeF64,
    initArena,
    alloc,
    mark,
    reset,
    allocUtf8,
    allocBytes,
    allocI32,
    allocF64,
    readStdBuf,
    readStdBufUtf8,
    call,
  };
}
