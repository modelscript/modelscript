// SPDX-License-Identifier: AGPL-3.0-or-later

export interface ParallelParseItem {
  id: number | string;
  text: string;
  lines?: number | undefined;
  bytes?: number | undefined;
}

export interface ParallelParseResult {
  id: number | string;
  clean: boolean;
  parseMs: number;
  lines: number;
  bytes: number;
}

export interface ParallelParserPoolOptions {
  /** Path to standalone `.wasm` or `.tables.bin` parser artifact. */
  wasmPath?: string | undefined;
  /** Explicit `.tables.bin` ("MSTB") path. */
  tablesPath?: string | undefined;
  /** Explicit `.tables.bin` ("MSTB") binary payload. */
  tablesBlob?: Uint8Array | ArrayBuffer | undefined;
  /** Number of worker threads (defaults to `min(availableParallelism, 8)`). */
  workers?: number | undefined;
}

export interface ParallelParserPool {
  readonly workerCount: number;
  parseBatch(items: readonly ParallelParseItem[]): Promise<{
    results: ParallelParseResult[];
    wallMs: number;
    workerParseMs: number;
    cleanFiles: number;
    totalLines: number;
    totalBytes: number;
  }>;
  dispose(): Promise<void>;
}

const WORKER_EVAL_SCRIPT = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  const { LspFacade, TreeSitterParser } = await import(workerData.bindingsUrl);
  const imports = {
    env: {
      abort: (msg, file, line, col) => {
        throw new Error("WASM abort: " + String(msg) + ":" + String(file) + ":" + String(line) + ":" + String(col));
      },
    },
    parser: { logInt: () => {} },
    engine: { debugLog: () => {} },
    host: { runHostQuery: () => 0 },
  };
  const instance = await WebAssembly.instantiate(workerData.wasmModule, imports);
  const exports = instance.exports;
  if (workerData.tablesBytes) {
    const u8 = new Uint8Array(workerData.tablesBytes);
    const ptr = exports.allocTablesBlob(u8.byteLength);
    if (!ptr) throw new Error("allocTablesBlob returned 0");
    new Uint8Array(exports.memory.buffer, ptr, u8.byteLength).set(u8);
    const rc = exports.initTablesFromBlob(ptr, u8.byteLength);
    if (rc !== 0) throw new Error("initTablesFromBlob failed: " + rc);
  }
  const facade = new LspFacade(exports);
  if (exports.configEnableMultiFile) exports.configEnableMultiFile.value = 0;
  if (exports.lsp_setConfigEnableMultiFile) exports.lsp_setConfigEnableMultiFile(false);
  const parser = new TreeSitterParser();
  parser.setLanguage(facade);

  parentPort.on("message", (msg) => {
    if (!msg || msg.type === "stop") {
      process.exit(0);
      return;
    }
    const items = msg.items || [];
    const results = new Array(items.length);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const t0 = performance.now();
      const tree = parser.parse(item.text);
      const parseMs = performance.now() - t0;
      const root = tree && tree.rootNode;
      const hasErr = !root || Boolean(typeof root.hasError === "function" ? root.hasError() : root.hasError);
      results[i] = {
        id: item.id,
        clean: !hasErr,
        parseMs,
        lines: item.lines || 0,
        bytes: item.bytes || item.text.length,
      };
    }
    parentPort.postMessage({ batchId: msg.batchId, results });
  });
  parentPort.postMessage({ ready: true });
})().catch((err) => {
  parentPort.postMessage({ fatal: err && err.stack ? err.stack : String(err) });
});
`;

/**
 * Spawns a pool of Node `worker_threads` sharing a single compiled `WebAssembly.Module`
 * (and optional MSTB tables blob) to parse independent files in parallel.
 */
export async function createParallelParserPool(options: ParallelParserPoolOptions): Promise<ParallelParserPool> {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const { Worker } = await import("node:worker_threads");

  const thisDir = path.dirname(fileURLToPath(import.meta.url));

  const findCoreWasmPath = (hint?: string): string => {
    const g = globalThis as Record<string, unknown>;
    const override = g["__msCoreWasmUrl"];
    if (typeof override === "string" && override.length > 0 && fs.existsSync(override)) {
      return override;
    }
    if (hint) {
      let cur = path.dirname(path.resolve(hint));
      const direct = path.join(cur, "modelscript-core.wasm");
      if (fs.existsSync(direct)) return direct;
      for (let i = 0; i < 8; i++) {
        const ws = path.join(cur, "packages", "dsl", "dist", "modelscript-core.wasm");
        if (fs.existsSync(ws)) return ws;
        const nm = path.join(cur, "node_modules", "@modelscript", "dsl", "dist", "modelscript-core.wasm");
        if (fs.existsSync(nm)) return nm;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    const localCandidates = [
      path.resolve(thisDir, "../../modelscript-core.wasm"),
      path.resolve(thisDir, "../../../dist/modelscript-core.wasm"),
    ];
    for (const c of localCandidates) {
      if (fs.existsSync(c)) return c;
    }
    throw new Error("Could not locate modelscript-core.wasm for parallel parser pool.");
  };

  const findBindingsUrl = (): string => {
    const candidates = [
      path.resolve(thisDir, "bindings.js"),
      path.resolve(thisDir, "../../../dist/bindings/javascript/bindings.js"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return pathToFileURL(c).href;
    }
    throw new Error("Could not locate compiled bindings.js for parallel parser pool workers.");
  };

  let tablesBytes: Uint8Array | null = null;
  let coreBytes: Uint8Array;

  if (options.tablesBlob) {
    tablesBytes = options.tablesBlob instanceof Uint8Array ? options.tablesBlob : new Uint8Array(options.tablesBlob);
    coreBytes = fs.readFileSync(findCoreWasmPath(options.wasmPath));
  } else if (options.tablesPath) {
    tablesBytes = fs.readFileSync(options.tablesPath);
    coreBytes = fs.readFileSync(findCoreWasmPath(options.tablesPath));
  } else if (options.wasmPath) {
    const p = options.wasmPath;
    if (p.endsWith(".tables.bin")) {
      tablesBytes = fs.readFileSync(p);
      coreBytes = fs.readFileSync(findCoreWasmPath(p));
    } else if (fs.existsSync(p)) {
      coreBytes = fs.readFileSync(p);
    } else {
      const sibling = p.replace(/\.wasm$/, ".tables.bin");
      if (!fs.existsSync(sibling)) {
        throw new Error(`Parser artifact not found at ${p} or ${sibling}`);
      }
      tablesBytes = fs.readFileSync(sibling);
      coreBytes = fs.readFileSync(findCoreWasmPath(sibling));
    }
  } else {
    throw new Error("createParallelParserPool requires wasmPath, tablesPath, or tablesBlob.");
  }

  const bindingsUrl = findBindingsUrl();
  const wasmModule = await WebAssembly.compile(coreBytes as BufferSource);
  const avail = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  const workerCount = Math.max(1, Math.min(options.workers ?? Math.min(avail, 8), 16));

  interface ManagedWorker {
    worker: import("node:worker_threads").Worker;
    pending: Map<number, (results: ParallelParseResult[]) => void>;
  }

  const workers: ManagedWorker[] = [];
  let nextBatchId = 1;

  await Promise.all(
    Array.from({ length: workerCount }, () => {
      return new Promise<void>((resolve, reject) => {
        const w = new Worker(WORKER_EVAL_SCRIPT, {
          eval: true,
          workerData: { wasmModule, tablesBytes, bindingsUrl },
        });
        const entry: ManagedWorker = { worker: w, pending: new Map() };
        workers.push(entry);

        const onMessage = (msg: {
          ready?: boolean;
          fatal?: string;
          batchId?: number;
          results?: ParallelParseResult[];
        }) => {
          if (msg.fatal) {
            reject(new Error(msg.fatal));
            return;
          }
          if (msg.ready) {
            resolve();
            return;
          }
          if (msg.batchId !== undefined && msg.results) {
            const cb = entry.pending.get(msg.batchId);
            if (cb) {
              entry.pending.delete(msg.batchId);
              cb(msg.results);
            }
          }
        };
        w.on("message", onMessage);
        w.on("error", reject);
      });
    }),
  );

  return {
    workerCount,
    async parseBatch(items: readonly ParallelParseItem[]) {
      const shards: ParallelParseItem[][] = Array.from({ length: workerCount }, () => []);
      // LPT greedy scheduling by byte length so large files do not form straggler tails
      const sorted = items
        .map((it) => ({
          id: it.id,
          text: it.text,
          lines: it.lines ?? 0,
          bytes: it.bytes ?? Buffer.byteLength(it.text, "utf8"),
        }))
        .sort((a, b) => b.bytes - a.bytes);
      const shardLoads = new Float64Array(workerCount);
      for (const item of sorted) {
        let bestIdx = 0;
        let bestLoad = shardLoads[0]!;
        for (let k = 1; k < workerCount; k++) {
          if (shardLoads[k]! < bestLoad) {
            bestLoad = shardLoads[k]!;
            bestIdx = k;
          }
        }
        shards[bestIdx]!.push(item);
        shardLoads[bestIdx]! += item.bytes;
      }

      const t0 = performance.now();
      const batchPromises = shards.map((shard, idx) => {
        if (shard.length === 0) return Promise.resolve<ParallelParseResult[]>([]);
        const mw = workers[idx]!;
        const batchId = nextBatchId++;
        return new Promise<ParallelParseResult[]>((resolve) => {
          mw.pending.set(batchId, resolve);
          mw.worker.postMessage({ batchId, items: shard });
        });
      });
      const parts = await Promise.all(batchPromises);
      const wallMs = performance.now() - t0;

      const results: ParallelParseResult[] = [];
      let workerParseMs = 0;
      let cleanFiles = 0;
      let totalLines = 0;
      let totalBytes = 0;
      for (const part of parts) {
        for (const r of part) {
          results.push(r);
          workerParseMs += r.parseMs;
          if (r.clean) cleanFiles++;
          totalLines += r.lines;
          totalBytes += r.bytes;
        }
      }
      return { results, wallMs, workerParseMs, cleanFiles, totalLines, totalBytes };
    },
    async dispose() {
      await Promise.all(
        workers.map(async (mw) => {
          try {
            mw.worker.postMessage({ type: "stop" });
            await mw.worker.terminate();
          } catch {
            // ignore shutdown race
          }
        }),
      );
    },
  };
}
