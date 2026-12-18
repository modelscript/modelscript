// SPDX-License-Identifier: AGPL-3.0-or-later
// Parallel Incremental Query Worker Pool using Node `worker_threads` + `SharedArrayBuffer`:
// - Atomic cancellation via `createCancelToken()`
// - Lock-free `Atomics.compareExchange` / `Atomics.wait` / `Atomics.notify` shared-memory
//   query claiming (`createSharedQueryTable()`) to deduplicate identical in-flight work across workers
// - Hydrates each worker with the coordinator's `QDB1` snapshot and returns sorted delta snapshots.
import fs from "node:fs";
import path from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const enc = new TextEncoder();
const dec = new TextDecoder();

const SQ_HDR_INTS = 4; // [slabOff, dedupHits, computedCount, reserved]
const SQ_SLOT_COUNT = 512;
const SQ_SLOT_INTS = 5; // [state(0=EMPTY,1=CLAIMED,2=READY), keyHash, ownerWorkerId, valOff, valLen]
const SQ_HDR_BYTES = SQ_HDR_INTS * 4;
const SQ_TABLE_BYTES = SQ_SLOT_COUNT * SQ_SLOT_INTS * 4;
const SQ_SLAB_START = SQ_HDR_BYTES + SQ_TABLE_BYTES;

function fnvHash(keyId, text) {
  let h = (2166136261 ^ keyId) | 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h === 0 ? 1 : h;
}

export function createCancelToken() {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  return {
    sab,
    view,
    cancel() {
      Atomics.store(view, 0, 1);
    },
    reset() {
      Atomics.store(view, 0, 0);
    },
    isCancelled() {
      return Atomics.load(view, 0) !== 0;
    },
  };
}

export function createSharedQueryTable(slabBytes = 1048576) {
  const sab = new SharedArrayBuffer(SQ_SLAB_START + slabBytes);
  const i32 = new Int32Array(sab);
  Atomics.store(i32, 0, 0);
  Atomics.store(i32, 1, 0);
  Atomics.store(i32, 2, 0);
  return {
    sab,
    getStats() {
      return {
        slabUsed: Atomics.load(i32, 0),
        dedupHits: Atomics.load(i32, 1),
        computedCount: Atomics.load(i32, 2),
      };
    },
  };
}

function readSharedPayload(sab, slot) {
  const i32 = new Int32Array(sab);
  const base = SQ_HDR_INTS + slot * SQ_SLOT_INTS;
  const valOff = Atomics.load(i32, base + 3);
  const valLen = Atomics.load(i32, base + 4);
  const u8 = new Uint8Array(sab, SQ_SLAB_START + valOff, valLen);
  return JSON.parse(dec.decode(Buffer.from(u8)));
}

function sharedTryClaim(sab, keyHash, workerId) {
  const i32 = new Int32Array(sab);
  const start = (keyHash >>> 0) & (SQ_SLOT_COUNT - 1);
  for (let probe = 0; probe < SQ_SLOT_COUNT; probe++) {
    const slot = (start + probe) & (SQ_SLOT_COUNT - 1);
    const base = SQ_HDR_INTS + slot * SQ_SLOT_INTS;
    const prev = Atomics.compareExchange(i32, base, 0, 1);
    if (prev === 0) {
      Atomics.store(i32, base + 1, keyHash);
      Atomics.store(i32, base + 2, workerId);
      return { status: "claimed", slot };
    }
    const existingHash = Atomics.load(i32, base + 1);
    if (existingHash === keyHash) {
      if (prev === 2) {
        Atomics.add(i32, 1, 1);
        return { status: "hit", slot, payload: readSharedPayload(sab, slot) };
      }
      if (prev === 1) {
        if (Atomics.load(i32, base + 2) === workerId) {
          return { status: "cycle", slot };
        }
        while (Atomics.load(i32, base) === 1) {
          Atomics.wait(i32, base, 1, 5000);
        }
        if (Atomics.load(i32, base) === 2) {
          Atomics.add(i32, 1, 1);
          return { status: "dedup_hit", slot, payload: readSharedPayload(sab, slot) };
        }
      }
    }
  }
  return { status: "overflow", slot: -1 };
}

function sharedPublish(sab, slot, payloadObj) {
  if (slot < 0) return;
  const bytes = enc.encode(JSON.stringify(payloadObj));
  const aligned = (bytes.length + 7) & ~7;
  const i32 = new Int32Array(sab);
  const off = Atomics.add(i32, 0, aligned);
  if (SQ_SLAB_START + off + bytes.length <= sab.byteLength) {
    new Uint8Array(sab, SQ_SLAB_START + off, bytes.length).set(bytes);
    const base = SQ_HDR_INTS + slot * SQ_SLOT_INTS;
    Atomics.store(i32, base + 3, off);
    Atomics.store(i32, base + 4, bytes.length);
    Atomics.store(i32, base, 2);
    Atomics.add(i32, 2, 1);
    Atomics.notify(i32, base);
  }
}

async function runWorkerBatch(wasmPath, snapBytes, tasks, cancelSab, sharedSab, workerId) {
  const cancelView = cancelSab ? new Int32Array(cancelSab) : null;
  if (cancelView && Atomics.load(cancelView, 0) !== 0) {
    return { results: [], snapRev: 0, snapshotBytes: null, cancelled: true };
  }

  const mod = await WebAssembly.compile(fs.readFileSync(wasmPath));
  let stdout = "";
  let stderr = "";
  let mem = null;
  const inst = await WebAssembly.instantiate(mod, {
    env: {
      host_print(p, l) {
        stdout += dec.decode(new Uint8Array(mem.buffer, p, l));
      },
      host_eprint(p, l) {
        stderr += dec.decode(new Uint8Array(mem.buffer, p, l));
      },
      host_read_file() {
        return -1;
      },
      host_write_file() {
        return 0;
      },
      host_list_dir() {
        return -1;
      },
      host_exec() {
        return -1;
      },
      host_arg_count() {
        return 0;
      },
      host_arg_get() {
        return -1;
      },
      host_exit() {},
    },
  });
  mem = inst.exports.memory;
  if (snapBytes && snapBytes.length >= 40 && typeof inst.exports.lspLoadSnapshot === "function") {
    const sp = inst.exports.lspAlloc(snapBytes.length + 16);
    new Uint8Array(mem.buffer).set(snapBytes, sp);
    inst.exports.lspLoadSnapshot(sp, snapBytes.length);
  }

  const results = [];
  for (const t of tasks) {
    if (cancelView && Atomics.load(cancelView, 0) !== 0) {
      if (typeof inst.exports.lspCancel === "function") inst.exports.lspCancel(1);
      return { results, snapRev: 0, snapshotBytes: null, cancelled: true };
    }
    const text = t.text ?? t.src ?? "";
    let claim = null;
    if (sharedSab) {
      claim = sharedTryClaim(sharedSab, fnvHash(t.fileId, text), workerId);
      if ((claim.status === "hit" || claim.status === "dedup_hit") && claim.payload) {
        results.push({ fileId: t.fileId, json: claim.payload.json, stderr: claim.payload.stderr, sharedDedup: true });
        continue;
      }
    }
    stdout = "";
    stderr = "";
    const bytes = enc.encode(text);
    const p = inst.exports.lspAlloc(bytes.length + 1);
    new Uint8Array(mem.buffer).set(bytes, p);
    new Uint8Array(mem.buffer, p + bytes.length, 1)[0] = 0;
    inst.exports.lspAnalyzeFile(t.fileId, p, bytes.length, t.durability ?? 0);
    const entry = {
      fileId: t.fileId,
      json: stdout ? JSON.parse(stdout) : null,
      stderr,
    };
    if (sharedSab && claim && claim.status === "claimed") {
      sharedPublish(sharedSab, claim.slot, { json: entry.json, stderr: entry.stderr });
    }
    results.push(entry);
  }

  let outSnap = null;
  let snapRev = 0;
  if (typeof inst.exports.lspSaveSnapshot === "function") {
    const cap = 524288;
    const sp = inst.exports.lspAlloc(cap);
    const n = inst.exports.lspSaveSnapshot(sp, cap);
    if (n > 40) {
      outSnap = Buffer.from(new Uint8Array(mem.buffer, sp, n));
      snapRev = outSnap.readInt32LE(8);
    }
  }
  return { results, snapRev, snapshotBytes: outSnap ? Array.from(outSnap) : null, cancelled: false };
}

if (!isMainThread) {
  if (workerData && workerData.sharedWasmMode) {
    const { wasmBytes, memory, fnName, args } = workerData;
    const mod = new WebAssembly.Module(Uint8Array.from(wasmBytes));
    const inst = new WebAssembly.Instance(mod, {
      env: {
        memory,
        host_print() {},
        host_eprint() {},
        host_read_file() {
          return -1;
        },
        host_write_file() {
          return 0;
        },
        host_list_dir() {
          return -1;
        },
        host_exec() {
          return -1;
        },
        host_arg_count() {
          return 0;
        },
        host_arg_get() {
          return -1;
        },
        host_exit() {},
      },
    });
    const res = inst.exports[fnName](...(args || []));
    parentPort.postMessage({ ok: true, result: res });
  } else {
    const { wasmPath, snapBytes, tasks, cancelSab, sharedSab, workerId } = workerData;
    runWorkerBatch(wasmPath, snapBytes ? Uint8Array.from(snapBytes) : null, tasks, cancelSab, sharedSab, workerId)
      .then((res) => parentPort.postMessage(res))
      .catch((err) => {
        throw err;
      });
  }
}

export async function runSharedWasmWorkers(wasmBytes, workerTasks, opts = {}) {
  const initialPages = opts.initialPages ?? 32;
  const maxPages = opts.maxPages ?? 1024;
  const memory = new WebAssembly.Memory({ initial: initialPages, maximum: maxPages, shared: true });
  const envImports = {
    env: {
      memory,
      host_print() {},
      host_eprint() {},
      host_read_file() {
        return -1;
      },
      host_write_file() {
        return 0;
      },
      host_list_dir() {
        return -1;
      },
      host_exec() {
        return -1;
      },
      host_arg_count() {
        return 0;
      },
      host_arg_get() {
        return -1;
      },
      host_exit() {},
    },
  };
  const coordInst = await WebAssembly.instantiate(wasmBytes, envImports);
  const coord = coordInst.instance;
  if (opts.initExport && typeof coord.exports[opts.initExport] === "function") {
    coord.exports[opts.initExport](...(opts.initArgs || []));
  }
  const wasmArr = Array.from(wasmBytes);
  const selfUrl = path.resolve(import.meta.dirname, "query-pool.mjs");
  const results = await Promise.all(
    workerTasks.map(
      (wt) =>
        new Promise((resolve, reject) => {
          const w = new Worker(selfUrl, {
            workerData: {
              sharedWasmMode: true,
              wasmBytes: wasmArr,
              memory,
              fnName: wt.fnName,
              args: wt.args || [],
            },
          });
          w.on("message", resolve);
          w.on("error", reject);
          w.on("exit", (code) => {
            if (code !== 0) reject(new Error(`shared wasm worker exited with ${code}`));
          });
        }),
    ),
  );
  return { memory, coordinator: coord, results };
}

export async function analyzeFilesParallel(
  wasmPath,
  coordinatorSnapBytes,
  files,
  maxWorkers = 4,
  cancelSab = null,
  sharedSab = null,
) {
  const count = Math.max(1, Math.min(files.length, maxWorkers));
  const buckets = Array.from({ length: count }, () => []);
  for (let i = 0; i < files.length; i++) {
    buckets[i % count].push(files[i]);
  }
  const snapArr = coordinatorSnapBytes ? Array.from(coordinatorSnapBytes) : null;
  const selfUrl = path.resolve(import.meta.dirname, "query-pool.mjs");

  const workerOutputs = await Promise.all(
    buckets
      .filter((b) => b.length > 0)
      .map(
        (tasks, idx) =>
          new Promise((resolve, reject) => {
            const w = new Worker(selfUrl, {
              workerData: { wasmPath, snapBytes: snapArr, tasks, cancelSab, sharedSab, workerId: idx + 1 },
            });
            w.on("message", resolve);
            w.on("error", reject);
            w.on("exit", (code) => {
              if (code !== 0) reject(new Error(`query-pool worker exited with ${code}`));
            });
          }),
      ),
  );
  // Sort ascending by snapshot revision so coordinator merges sibling batches monotonically.
  workerOutputs.sort((a, b) => (a.snapRev || 0) - (b.snapRev || 0));
  return workerOutputs;
}

const QDB1_MAGIC = 0x31424451;

/** Persist a QDB1 binary snapshot buffer to disk atomically. */
export function saveQuerySnapshotFile(filePath, snapBytes) {
  if (!filePath || !snapBytes || snapBytes.length < 40) return false;
  const view = new DataView(snapBytes.buffer, snapBytes.byteOffset, snapBytes.byteLength);
  if (view.getInt32(0, true) !== QDB1_MAGIC) return false;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, snapBytes);
  fs.renameSync(tmpPath, filePath);
  return true;
}

/** Load and validate a QDB1 binary snapshot buffer from disk (returns Uint8Array or null). */
export function loadQuerySnapshotFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const buf = fs.readFileSync(filePath);
  if (buf.length < 40) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getInt32(0, true) !== QDB1_MAGIC) return null;
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}
