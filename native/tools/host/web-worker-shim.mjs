// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser & Node ESM Web Worker shim for ModelScript WASM `FrozenRegion<T>` transfers.
// Uses zero-copy `SharedArrayBuffer` when COOP/COEP cross-origin isolation is available,
// and seamlessly falls back to `postMessage(..., [transferable])` O(1) ArrayBuffer transfer
// when `SharedArrayBuffer` is unavailable (or when `forceTransferable: true`).

export function isBrowserMainThread() {
  return typeof window !== "undefined" && typeof document !== "undefined" && typeof WorkerGlobalScope === "undefined";
}

export function safeAtomicWait32(i32Array, index, expected, timeoutMs = Infinity, opts = {}) {
  if (opts.simulateBrowserMainThread || isBrowserMainThread()) {
    throw new Error("cannot block main UI thread; use await AsyncMutex.lock() or wrapAsyncFuture()");
  }
  return Atomics.wait(i32Array, index, expected, timeoutMs);
}

export async function waitAsync32(i32Array, index, expected, timeoutMs = Infinity) {
  if (typeof Atomics !== "undefined" && typeof Atomics.waitAsync === "function") {
    const res = Atomics.waitAsync(i32Array, index, expected, timeoutMs);
    return await res.value;
  }
  if (Atomics.load(i32Array, index) !== expected) {
    return "not-equal";
  }
  const hasTimeout = Number.isFinite(timeoutMs);
  const deadline = hasTimeout ? Date.now() + Math.max(0, timeoutMs) : Infinity;
  if (hasTimeout && timeoutMs <= 0) {
    return "timed-out";
  }
  while (true) {
    await new Promise((resolve) => {
      if (typeof setTimeout === "function") setTimeout(resolve, 0);
      else queueMicrotask(resolve);
    });
    if (Atomics.load(i32Array, index) !== expected) {
      return "ok";
    }
    if (Date.now() >= deadline) {
      return "timed-out";
    }
  }
}

export function wrapAsyncFuture(instance, futPtr, pollExport, resultExport, opts = {}) {
  const pollFn = instance?.exports?.[pollExport];
  if (typeof pollFn !== "function") {
    return Promise.reject(new Error(`Missing poll export: ${pollExport}`));
  }
  const hasResult = resultExport !== null && resultExport !== undefined;
  const resultFn = hasResult ? instance?.exports?.[resultExport] : null;
  if (hasResult && typeof resultFn !== "function") {
    return Promise.reject(new Error(`Missing result export: ${resultExport}`));
  }
  const maxPolls = opts.maxPolls ?? Infinity;
  return new Promise((resolve, reject) => {
    let polls = 0;
    const step = () => {
      try {
        polls += 1;
        const done = pollFn(futPtr);
        if (done) {
          resolve(hasResult ? resultFn(futPtr) : futPtr);
          return;
        }
        if (polls >= maxPolls) {
          reject(new Error(`wrapAsyncFuture exceeded maxPolls (${maxPolls}) for ${pollExport}`));
          return;
        }
        if ((polls & 63) === 0 && typeof setTimeout === "function") {
          setTimeout(step, 0);
        } else {
          queueMicrotask(step);
        }
      } catch (err) {
        reject(err);
      }
    };
    queueMicrotask(step);
  });
}

export function isSharedArrayBufferAvailable() {
  if (typeof SharedArrayBuffer === "undefined") return false;
  // In browsers, SharedArrayBuffer requires cross-origin isolation (COOP/COEP).
  if (typeof globalThis.crossOriginIsolated === "boolean") {
    return globalThis.crossOriginIsolated === true;
  }
  return true;
}

export function extractFrozenRegionSlice(memory, bytePtr, byteLen, opts = {}) {
  const ptr = bytePtr >>> 0;
  const len = byteLen >>> 0;
  const forceTransferable = opts.forceTransferable === true;
  const isShared =
    !forceTransferable && typeof SharedArrayBuffer !== "undefined" && memory?.buffer instanceof SharedArrayBuffer;
  if (isShared) {
    return { mode: "shared", bytePtr: ptr, byteLen: len };
  }
  const src = new Uint8Array(memory.buffer, ptr, len);
  const transferBuf = new ArrayBuffer(len);
  new Uint8Array(transferBuf).set(src);
  return { mode: "transferable", buffer: transferBuf, byteLen: len };
}

export function injectFrozenRegionSlice(memory, allocFn, buffer) {
  const len = buffer.byteLength >>> 0;
  const bytePtr = allocFn(len) >>> 0;
  new Uint8Array(memory.buffer, bytePtr, len).set(new Uint8Array(buffer));
  return { bytePtr, byteLen: len };
}

export function createBrowserHostImports(getMem, opts = {}) {
  const decoder = new TextDecoder("utf-8");
  const onPrint = opts.onPrint || (() => {});
  const onEprint = opts.onEprint || (() => {});
  const readUtf8 = (ptr, len) => {
    const m = getMem();
    if (!m || len <= 0) return "";
    return decoder.decode(new Uint8Array(m.buffer, ptr >>> 0, len >>> 0));
  };
  const wasi_snapshot_preview1 = {
    fd_write(fd, iovs, iovsLen, nwrittenPtr) {
      const m = getMem();
      const view = new DataView(m.buffer);
      let total = 0;
      for (let i = 0; i < iovsLen; i++) {
        const ptr = view.getUint32(iovs + i * 8, true);
        const len = view.getUint32(iovs + i * 8 + 4, true);
        const text = readUtf8(ptr, len);
        if (fd === 1) onPrint(text);
        else onEprint(text);
        total += len;
      }
      view.setUint32(nwrittenPtr >>> 0, total, true);
      return 0;
    },
    proc_exit(code) {
      if (opts.onExit) opts.onExit(code | 0);
      else throw new Error(`proc_exit(${code | 0})`);
    },
    args_sizes_get(argcPtr, bufSizePtr) {
      const view = new DataView(getMem().buffer);
      view.setUint32(argcPtr >>> 0, 0, true);
      view.setUint32(bufSizePtr >>> 0, 0, true);
      return 0;
    },
    args_get() {
      return 0;
    },
    environ_sizes_get(countPtr, bufSizePtr) {
      const view = new DataView(getMem().buffer);
      view.setUint32(countPtr >>> 0, 0, true);
      view.setUint32(bufSizePtr >>> 0, 0, true);
      return 0;
    },
    environ_get() {
      return 0;
    },
    clock_time_get(_id, _prec, outPtr) {
      const view = new DataView(getMem().buffer);
      const ns = BigInt(Math.floor(performance.now() * 1e6));
      view.setBigUint64(outPtr >>> 0, ns, true);
      return 0;
    },
    random_get(bufPtr, bufLen) {
      const target = new Uint8Array(getMem().buffer, bufPtr >>> 0, bufLen >>> 0);
      if (globalThis.crypto?.getRandomValues) {
        globalThis.crypto.getRandomValues(target);
      }
      return 0;
    },
    fd_close() {
      return 0;
    },
    fd_read() {
      return 8;
    },
    fd_seek() {
      return 8;
    },
    fd_fdstat_get() {
      return 8;
    },
    path_open() {
      return 44;
    },
    path_create_directory() {
      return 44;
    },
    path_unlink_file() {
      return 44;
    },
    path_remove_directory() {
      return 44;
    },
    path_filestat_get() {
      return 44;
    },
    path_rename() {
      return 44;
    },
  };
  const env = {
    host_thread_id: () => opts.threadId || 0,
    host_thread_spawn: () => -1,
    host_thread_join: () => -1,
    host_thread_yield: () => {},
  };
  if (opts.sharedMemory) {
    env.memory = opts.sharedMemory;
  }
  return { env, wasi_snapshot_preview1 };
}

function buildWorkerScript(isNode) {
  const header = isNode
    ? `import { parentPort, workerData } from "node:worker_threads";
       const post = (msg, transfer) => parentPort.postMessage(msg, transfer);
       const onMsg = (cb) => parentPort.on("message", cb);
       const initData = workerData;`
    : `const post = (msg, transfer) => self.postMessage(msg, transfer);
       const onMsg = (cb) => { self.onmessage = (ev) => cb(ev.data); };
       let initData = null;`;

  return `${header}
    let wasmMod = null;
    let instance = null;
    let memory = null;
    let fallbackOffset = 1024;

    function createImports(mem) {
      const wasi = {
        fd_write(_fd, _iovs, _len, nw) { new DataView(mem.buffer).setUint32(nw >>> 0, 0, true); return 0; },
        proc_exit(c) { throw new Error("exit(" + c + ")"); },
        args_sizes_get(a, b) { const v = new DataView(mem.buffer); v.setUint32(a >>> 0, 0, true); v.setUint32(b >>> 0, 0, true); return 0; },
        args_get() { return 0; },
        environ_sizes_get(a, b) { const v = new DataView(mem.buffer); v.setUint32(a >>> 0, 0, true); v.setUint32(b >>> 0, 0, true); return 0; },
        environ_get() { return 0; },
        clock_time_get(_i, _p, out) { new DataView(mem.buffer).setBigUint64(out >>> 0, 0n, true); return 0; },
        random_get() { return 0; },
        fd_close() { return 0; }, fd_read() { return 8; }, fd_seek() { return 8; },
        fd_fdstat_get() { return 8; }, path_open() { return 44; },
        path_create_directory() { return 44; }, path_unlink_file() { return 44; },
        path_remove_directory() { return 44; }, path_filestat_get() { return 44; }, path_rename() { return 44; },
      };
      const env = { memory: mem, host_thread_id: () => 1, host_thread_spawn: () => -1, host_thread_join: () => -1, host_thread_yield: () => {} };
      return { env, wasi_snapshot_preview1: wasi };
    }

    async function ensureReady(msg) {
      if (instance) return;
      const bytes = msg.wasmBytes;
      wasmMod = msg.wasmModule || (bytes ? await WebAssembly.compile(bytes) : null);
      if (msg.sharedMemory) {
        memory = msg.sharedMemory;
      } else {
        memory = new WebAssembly.Memory({ initial: 64, maximum: 256, shared: false });
      }
      const imports = createImports(memory);
      // Only supply env.memory if the module imports it.
      const importsMem = WebAssembly.Module.imports(wasmMod).some(
        (imp) => imp.module === "env" && imp.name === "memory" && imp.kind === "memory",
      );
      if (!importsMem) delete imports.env.memory;
      instance = new WebAssembly.Instance(wasmMod, imports);
      if (!importsMem && instance.exports.memory) {
        memory = instance.exports.memory;
      }
    }

    function allocInWorker(len) {
      if (typeof instance.exports.alloc === "function") return instance.exports.alloc(len) >>> 0;
      const ptr = (fallbackOffset + 7) & ~7;
      fallbackOffset = ptr + len;
      return ptr;
    }

    async function handle(msg) {
      if (msg.type === "init") {
        await ensureReady(msg);
        post({ type: "ready" });
        return;
      }
      if (msg.type === "callFrozen") {
        const { id, exportName, mode, bytePtr, byteLen, buffer } = msg;
        try {
          if (exportName === "__echo_bytes__") {
            let outBuf;
            if (mode === "shared") {
              const src = new Uint8Array(memory.buffer, bytePtr >>> 0, byteLen >>> 0);
              outBuf = new ArrayBuffer(byteLen >>> 0);
              new Uint8Array(outBuf).set(src);
              post({ type: "result", id, mode: "shared", bytePtr, byteLen, ok: true, checksum: src.reduce((a, b) => (a + b) | 0, 0) });
              return;
            }
            const dstPtr = allocInWorker(buffer.byteLength);
            new Uint8Array(memory.buffer, dstPtr, buffer.byteLength).set(new Uint8Array(buffer));
            const bytes = new Uint8Array(memory.buffer, dstPtr, buffer.byteLength);
            const checksum = bytes.reduce((a, b) => (a + b) | 0, 0);
            outBuf = new ArrayBuffer(buffer.byteLength);
            new Uint8Array(outBuf).set(bytes);
            post({ type: "result", id, mode: "transferable", buffer: outBuf, byteLen: buffer.byteLength, ok: true, checksum }, [outBuf]);
            return;
          }
          const fn = instance.exports[exportName];
          if (typeof fn !== "function") throw new Error("Missing export: " + exportName);
          let ptr = bytePtr >>> 0;
          let len = byteLen >>> 0;
          if (mode === "transferable") {
            ptr = allocInWorker(buffer.byteLength);
            len = buffer.byteLength;
            new Uint8Array(memory.buffer, ptr, len).set(new Uint8Array(buffer));
          }
          const rc = fn(ptr, len) | 0;
          post({ type: "result", id, mode, rc, ok: true });
        } catch (err) {
          post({ type: "result", id, ok: false, error: String(err) });
        }
      }
    }

    onMsg((msg) => { handle(msg); });
    if (initData) { ensureReady(initData).then(() => post({ type: "ready" })); }
  `;
}

export async function createWorkerPool({
  wasmBytes,
  sharedMemory = null,
  concurrency = 2,
  forceTransferable = false,
} = {}) {
  const isNode = typeof process !== "undefined" && Boolean(process.versions?.node);
  const useShared =
    !forceTransferable && isSharedArrayBufferAvailable() && sharedMemory?.buffer instanceof SharedArrayBuffer;
  const wasmModule = wasmBytes ? await WebAssembly.compile(wasmBytes) : null;
  const workers = [];
  const pending = new Map();
  let nextId = 1;
  let rr = 0;

  let NodeWorker = null;
  if (isNode) {
    ({ Worker: NodeWorker } = await import("node:worker_threads"));
  }

  const workerCount = Math.max(1, concurrency | 0);
  const script = buildWorkerScript(isNode);

  for (let i = 0; i < workerCount; i++) {
    let w;
    let readyPromise;
    if (isNode) {
      w = new NodeWorker(script, {
        eval: true,
        workerData: {
          wasmModule,
          sharedMemory: useShared ? sharedMemory : null,
        },
      });
      readyPromise = new Promise((resolve, reject) => {
        const onReady = (msg) => {
          if (msg?.type === "ready") {
            w.off("message", onReady);
            resolve();
          }
        };
        w.on("message", onReady);
        w.on("error", reject);
      });
      w.on("message", (msg) => {
        if (msg?.type === "result" && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.ok) resolve(msg);
          else reject(new Error(msg.error || "Worker error"));
        }
      });
    } else {
      const blob = new Blob([script], { type: "application/javascript" });
      const url = URL.createObjectURL(blob);
      w = new Worker(url, { type: "module" });
      readyPromise = new Promise((resolve, reject) => {
        w.onmessage = (ev) => {
          const msg = ev.data;
          if (msg?.type === "ready") {
            resolve();
          } else if (msg?.type === "result" && pending.has(msg.id)) {
            const { resolve: res, reject: rej } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.ok) res(msg);
            else rej(new Error(msg.error || "Worker error"));
          }
        };
        w.onerror = reject;
      });
      w.postMessage({ type: "init", wasmBytes, sharedMemory: useShared ? sharedMemory : null });
    }
    await readyPromise;
    workers.push(w);
  }

  return {
    mode: useShared ? "shared" : "transferable",
    async callFrozen(exportName, bytePtr, byteLen, sourceMemory) {
      const id = nextId++;
      const w = workers[rr % workers.length];
      rr += 1;
      const slice = extractFrozenRegionSlice(sourceMemory, bytePtr, byteLen, {
        forceTransferable: !useShared,
      });
      const resultPromise = new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
      });
      if (slice.mode === "transferable") {
        const transferredBuf = slice.buffer;
        w.postMessage(
          { type: "callFrozen", id, exportName, mode: "transferable", buffer: transferredBuf, byteLen: slice.byteLen },
          [transferredBuf],
        );
        return { response: await resultPromise, sourceBufferDetached: transferredBuf.byteLength === 0 };
      }
      w.postMessage({
        type: "callFrozen",
        id,
        exportName,
        mode: "shared",
        bytePtr: slice.bytePtr,
        byteLen: slice.byteLen,
      });
      return { response: await resultPromise, sourceBufferDetached: false };
    },
    async close() {
      for (const w of workers) {
        if (typeof w.terminate === "function") await w.terminate();
      }
      workers.length = 0;
    },
  };
}
