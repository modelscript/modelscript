#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, workerData } from "node:worker_threads";

const selfPath = fileURLToPath(import.meta.url);

const EAGAIN_PAUSE = new Int32Array(new SharedArrayBuffer(4));

function createEnvImports(getMem, cliArgs, getThreadId, onSpawnThread, opts = {}) {
  const baseDir = opts.baseDir || null;
  const resolveHostPath = (p) => (baseDir ? path.resolve(baseDir, p) : p);
  const onExit = opts.onExit || ((code) => process.exit(code | 0));
  const onStdout = opts.onStdout || null;
  const onStderr = opts.onStderr || null;

  function readUtf8(ptr, len) {
    const mem = getMem();
    const bytes = new Uint8Array(mem.buffer, ptr >>> 0, len >>> 0);
    return Buffer.from(bytes).toString("utf8");
  }

  function writeFdSync(fd, ptr, len) {
    const total = len | 0;
    if (total <= 0) return;
    const mem = getMem();
    const chunk = Buffer.from(new Uint8Array(mem.buffer, ptr >>> 0, total >>> 0));
    if (fd === 1 && onStdout) {
      onStdout(chunk);
      return;
    }
    if (fd === 2 && onStderr) {
      onStderr(chunk);
      return;
    }
    let written = 0;
    while (written < chunk.length) {
      try {
        const n = fs.writeSync(fd, chunk, written, chunk.length - written);
        if (n <= 0) break;
        written += n;
      } catch (err) {
        if (err && err.code === "EINTR") continue;
        if (err && err.code === "EAGAIN") {
          Atomics.wait(EAGAIN_PAUSE, 0, 0, 1);
          continue;
        }
        throw err;
      }
    }
  }

  function writeBytes(ptr, buf, maxLen) {
    const mem = getMem();
    const n = Math.min(buf.length, maxLen >>> 0);
    const view = new Uint8Array(mem.buffer, ptr >>> 0, n);
    view.set(buf.subarray(0, n));
    return n;
  }

  return {
    host_print(ptr, len) {
      writeFdSync(1, ptr, len);
    },
    host_eprint(ptr, len) {
      writeFdSync(2, ptr, len);
    },
    host_read_file(pathPtr, pathLen, outPtr, maxLen) {
      try {
        const filePath = resolveHostPath(readUtf8(pathPtr, pathLen));
        const data = fs.readFileSync(filePath);
        if (data.length > maxLen >>> 0) return -2;
        return writeBytes(outPtr, data, maxLen);
      } catch {
        return -1;
      }
    },
    host_write_file(pathPtr, pathLen, dataPtr, dataLen) {
      try {
        const mem = getMem();
        const filePath = resolveHostPath(readUtf8(pathPtr, pathLen));
        const bytes = new Uint8Array(mem.buffer, dataPtr >>> 0, dataLen >>> 0);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, Buffer.from(bytes));
        return 0;
      } catch {
        return -1;
      }
    },
    host_list_dir(pathPtr, pathLen, outPtr, maxLen) {
      try {
        const dirPath = resolveHostPath(readUtf8(pathPtr, pathLen));
        const st = fs.statSync(dirPath);
        if (!st.isDirectory()) return -1;
        const entries = fs.readdirSync(dirPath, { withFileTypes: true });
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        let listing = "";
        for (const ent of entries) {
          listing += ent.isDirectory() ? `${ent.name}/\n` : `${ent.name}\n`;
        }
        return writeBytes(outPtr, Buffer.from(listing, "utf8"), maxLen);
      } catch {
        return -1;
      }
    },
    host_exec(cmdPtr, cmdLen, outPtr, maxLen) {
      try {
        const cmd = readUtf8(cmdPtr, cmdLen);
        const res = execFileSync("bash", ["-lc", cmd], { maxBuffer: maxLen >>> 0, timeout: 15000 });
        return writeBytes(outPtr, res, maxLen);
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
      onExit(code | 0);
    },
    host_thread_id() {
      return getThreadId() | 0;
    },
    host_thread_spawn(fnTableIdx, argPtr) {
      return onSpawnThread(fnTableIdx | 0, argPtr | 0);
    },
    host_http_post(urlPtr, urlLen, bodyPtr, bodyLen, outPtr, maxLen) {
      try {
        const url = readUtf8(urlPtr, urlLen);
        const body = readUtf8(bodyPtr, bodyLen);
        const res = execFileSync(
          "curl",
          ["-sS", "-m", "5", "-X", "POST", "-H", "Content-Type: application/sparql-query", "--data-binary", body, url],
          { maxBuffer: maxLen >>> 0 },
        );
        return writeBytes(outPtr, res, maxLen);
      } catch {
        return -1;
      }
    },
    dom_query: () => 0,
    dom_create_elem: () => 0,
    dom_create_text: () => 0,
    dom_set_attr() {},
    dom_append() {},
    dom_on() {},
    // AssemblyScript --runtime stub abort handler (ignored in stage2+)
    abort(msgPtr, filePtr, line, col) {
      const msg = `WASM abort at line ${line}:${col}\n`;
      if (onStderr) onStderr(Buffer.from(msg, "utf8"));
      else process.stderr.write(msg);
      onExit(1);
    },
  };
}

function findExportedTable(exports) {
  if (exports.__indirect_function_table instanceof WebAssembly.Table) {
    return exports.__indirect_function_table;
  }
  if (exports.table instanceof WebAssembly.Table) {
    return exports.table;
  }
  for (const val of Object.values(exports)) {
    if (val instanceof WebAssembly.Table) return val;
  }
  return null;
}

function createThreadSpawner({ getWasmBytesArr, getMem, getInstance, cliArgs, tidCounterSab }) {
  const tidView = new Int32Array(tidCounterSab);
  const workerPromises = [];

  function spawnThread(fnTableIdx, argPtr) {
    const mem = getMem();
    const inst = getInstance();
    if (!mem || !(mem.buffer instanceof SharedArrayBuffer) || !inst) {
      return -1;
    }
    const table = findExportedTable(inst.exports);
    const hasEntry = typeof inst.exports.__wasm_thread_entry === "function" || table !== null;
    if (!hasEntry) {
      return -1;
    }
    const tid = Atomics.add(tidView, 0, 1);
    const wasmBytesArr = getWasmBytesArr();
    const p = new Promise((resolve, reject) => {
      const w = new Worker(selfPath, {
        argv: ["--worker-entry"],
        workerData: {
          workerEntry: true,
          wasmBytes: wasmBytesArr,
          memory: mem,
          fnTableIdx,
          argPtr,
          threadId: tid,
          cliArgs,
          tidCounterSab,
        },
      });
      w.on("error", reject);
      w.on("exit", (code) => {
        if (code !== 0) reject(new Error(`WASM worker thread ${tid} exited with code ${code}`));
        else resolve();
      });
    });
    workerPromises.push(p);
    return tid;
  }

  return { spawnThread, workerPromises };
}

async function runWorkerEntry() {
  const { wasmBytes, memory, fnTableIdx, argPtr, threadId, cliArgs, tidCounterSab } = workerData;
  const rawBytes = Uint8Array.from(wasmBytes);
  const mod = new WebAssembly.Module(rawBytes);
  let wasmMemory = memory;
  let instance = null;

  const { spawnThread, workerPromises } = createThreadSpawner({
    getWasmBytesArr: () => wasmBytes,
    getMem: () => wasmMemory,
    getInstance: () => instance,
    cliArgs: cliArgs || [],
    tidCounterSab,
  });

  const env = createEnvImports(
    () => wasmMemory,
    cliArgs || [],
    () => threadId,
    spawnThread,
  );
  const modImports = WebAssembly.Module.imports(mod);
  if (modImports.some((im) => im.module === "env" && im.name === "memory" && im.kind === "memory")) {
    env.memory = memory;
  }

  instance = new WebAssembly.Instance(mod, { env });
  wasmMemory = instance.exports.memory || wasmMemory;

  if (typeof instance.exports.__wasm_thread_entry === "function") {
    instance.exports.__wasm_thread_entry(fnTableIdx, argPtr);
  } else {
    const table = findExportedTable(instance.exports);
    if (table) {
      const fn = table.get(fnTableIdx);
      if (typeof fn === "function") fn(argPtr);
    }
  }

  if (workerPromises.length > 0) {
    await Promise.all(workerPromises);
  }
}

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
  return { initial: 32, maximum: 1024, hasMax: true, shared: true };
}

export class WasmExitError extends Error {
  constructor(code) {
    super(`WASM exited with code ${code}`);
    this.code = code | 0;
  }
}

export class NeedsSubprocessError extends Error {
  constructor(reason) {
    super(reason);
  }
}

const moduleCache = new Map();

function getCachedWasmModule(resolvedPath) {
  const st = fs.statSync(resolvedPath);
  const cached = moduleCache.get(resolvedPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return { ...cached, cacheHit: true };
  }
  const wasmBytes = fs.readFileSync(resolvedPath);
  const mod = new WebAssembly.Module(wasmBytes);
  const modImports = WebAssembly.Module.imports(mod);
  const importsMemory = modImports.some((im) => im.module === "env" && im.name === "memory" && im.kind === "memory");
  const memLimits = importsMemory ? parseEnvMemoryImportLimits(wasmBytes) : null;
  const entry = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    mod,
    importsMemory,
    memLimits,
  };
  moduleCache.set(resolvedPath, entry);
  return { ...entry, cacheHit: false };
}

export function runWasmSync(wasmPath, cliArgs = [], options = {}) {
  const baseDir = options.cwd || process.cwd();
  const resolvedPath = path.resolve(baseDir, wasmPath);
  const { mod, importsMemory, memLimits } = getCachedWasmModule(resolvedPath);

  let wasmMemory = null;
  const stdoutChunks = options.captureStdout ? [] : null;
  const stderrChunks = options.captureStderr ? [] : null;

  const env = createEnvImports(
    () => wasmMemory,
    cliArgs,
    () => 0,
    () => {
      throw new NeedsSubprocessError("host_thread_spawn");
    },
    {
      baseDir,
      onExit: (code) => {
        throw new WasmExitError(code);
      },
      onStdout: stdoutChunks ? (chunk) => stdoutChunks.push(chunk) : null,
      onStderr: stderrChunks ? (chunk) => stderrChunks.push(chunk) : null,
    },
  );

  if (importsMemory) {
    const lim = memLimits;
    const memOpts = {
      initial: lim.initial,
      shared: lim.shared,
    };
    if (lim.hasMax) memOpts.maximum = lim.maximum;
    else if (lim.shared) memOpts.maximum = Math.max(lim.initial, 1024);
    wasmMemory = new WebAssembly.Memory(memOpts);
    env.memory = wasmMemory;
  }

  const instance = new WebAssembly.Instance(mod, { env });
  wasmMemory = instance.exports.memory || wasmMemory;
  if (!wasmMemory) {
    throw new Error(`WASM module '${resolvedPath}' must export 'memory'`);
  }

  const entry = instance.exports.main || instance.exports._start;
  if (typeof entry !== "function") {
    throw new Error(`WASM module '${resolvedPath}' must export 'main' or '_start'`);
  }

  let status = 0;
  try {
    status = entry() | 0;
  } catch (err) {
    if (err instanceof WasmExitError) {
      status = err.code;
    } else {
      throw err;
    }
  }

  return {
    status,
    stdout: stdoutChunks ? Buffer.concat(stdoutChunks).toString("utf8") : "",
    stderr: stderrChunks ? Buffer.concat(stderrChunks).toString("utf8") : "",
  };
}

async function runMain() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error("Usage: run-wasm.mjs <module.wasm> [args...]");
    process.exit(1);
  }

  const wasmPath = path.resolve(args[0]);
  const cliArgs = args.slice(1);
  const wasmBytes = fs.readFileSync(wasmPath);
  const mod = await WebAssembly.compile(wasmBytes);
  const modImports = WebAssembly.Module.imports(mod);
  const importsMemory = modImports.some((im) => im.module === "env" && im.name === "memory" && im.kind === "memory");

  let wasmMemory = null;
  let instance = null;
  const tidCounterSab = new SharedArrayBuffer(4);
  Atomics.store(new Int32Array(tidCounterSab), 0, 1);

  let cachedWasmBytesArr = null;
  const { spawnThread, workerPromises } = createThreadSpawner({
    getWasmBytesArr: () => {
      if (!cachedWasmBytesArr) cachedWasmBytesArr = Array.from(wasmBytes);
      return cachedWasmBytesArr;
    },
    getMem: () => wasmMemory,
    getInstance: () => instance,
    cliArgs,
    tidCounterSab,
  });

  const env = createEnvImports(
    () => wasmMemory,
    cliArgs,
    () => 0,
    spawnThread,
  );

  if (importsMemory) {
    const lim = parseEnvMemoryImportLimits(wasmBytes);
    const memOpts = {
      initial: lim.initial,
      shared: lim.shared,
    };
    if (lim.hasMax) memOpts.maximum = lim.maximum;
    else if (lim.shared) memOpts.maximum = Math.max(lim.initial, 1024);
    wasmMemory = new WebAssembly.Memory(memOpts);
    env.memory = wasmMemory;
  }

  instance = await WebAssembly.instantiate(mod, { env });

  wasmMemory = instance.exports.memory || wasmMemory;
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
  if (workerPromises.length > 0) {
    await Promise.all(workerPromises);
  }
  process.exit(code);
}

const isMainScript = Boolean(process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath));

if (!isMainThread && (workerData?.workerEntry || process.argv.includes("--worker-entry"))) {
  runWorkerEntry().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
} else if (isMainScript) {
  await runMain();
}
