// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WebAssembly / WASI Preview 1 (`wasi_snapshot_preview1` + `env`) Runtime Bridge
 * for `CStdlibRuntime`.
 *
 * Allows compiled C `.wasm` modules to execute deterministically in Node.js or
 * browsers against ModelScript's sandboxed `stdout`, `stderr`, `stdin`,
 * `virtualFiles`, deterministic clock, and `<math.h>`/`<netinet/in.h>` intrinsics.
 */

import { CStdlibRuntime, type CStdlibRuntimeOptions } from "./sim-runtime.js";

export class WasiExitError extends Error {
  constructor(public readonly code: number) {
    super(`WASI proc_exit(${code})`);
    this.name = "WasiExitError";
  }
}

export interface CLibcWasmBridgeOptions {
  getTime?: (() => number) | undefined;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
}

export interface RunWasmWithCLibcOptions extends CStdlibRuntimeOptions, CLibcWasmBridgeOptions {
  time?: number | undefined;
  entry?: string | undefined;
}

export interface RunWasmWithCLibcResult {
  instance: WebAssembly.Instance;
  exports: WebAssembly.Exports;
  runtime: CStdlibRuntime;
  exitCode: number;
  stdout: string[];
  stderr: string[];
  files: Record<string, string>;
}

const ERRNO_SUCCESS = 0;
const ERRNO_BADF = 8;
const ERRNO_INVAL = 28;
const FILETYPE_CHARACTER_DEVICE = 2;
const FILETYPE_REGULAR_FILE = 4;

/**
 * Builds `wasi_snapshot_preview1` + `env` WebAssembly import objects wired
 * directly to a `CStdlibRuntime` instance.
 */
export function createCLibcWasmImports(
  runtime: CStdlibRuntime,
  getMemory: () => WebAssembly.Memory,
  options?: CLibcWasmBridgeOptions,
): {
  wasi_snapshot_preview1: Record<string, WebAssembly.ImportValue>;
  env: Record<string, WebAssembly.ImportValue>;
} {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const argStrings = options?.args ?? ["modelscript.wasm"];
  const envStrings = Object.entries(options?.env ?? {}).map(([k, v]) => `${k}=${v}`);

  const wasi: Record<string, WebAssembly.ImportValue> = {
    fd_write(fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
      const mem = getMemory();
      const view = new DataView(mem.buffer);
      const bytes = new Uint8Array(mem.buffer);
      let total = 0;

      for (let i = 0; i < iovsLen; i++) {
        const ptr = view.getUint32(iovsPtr + i * 8, true);
        const len = view.getUint32(iovsPtr + i * 8 + 4, true);
        const text = decoder.decode(bytes.subarray(ptr, ptr + len));
        if (fd === 1) {
          runtime.stdout.push(text);
        } else if (fd === 2) {
          runtime.stderr.push(text);
        } else {
          const entry = runtime.fds.get(fd);
          if (!entry) return ERRNO_BADF;
          entry.data += text;
          entry.pos += text.length;
        }
        total += len;
      }

      view.setUint32(nwrittenPtr, total, true);
      return ERRNO_SUCCESS;
    },

    fd_read(fd: number, iovsPtr: number, iovsLen: number, nreadPtr: number): number {
      const mem = getMemory();
      const view = new DataView(mem.buffer);
      const bytes = new Uint8Array(mem.buffer);
      let total = 0;

      for (let i = 0; i < iovsLen; i++) {
        const ptr = view.getUint32(iovsPtr + i * 8, true);
        const len = view.getUint32(iovsPtr + i * 8 + 4, true);
        if (fd === 0) {
          const chunk = runtime.readStdinBytes(len);
          bytes.set(chunk, ptr);
          total += chunk.length;
          if (chunk.length < len) break;
        } else {
          const entry = runtime.fds.get(fd);
          if (!entry) return ERRNO_BADF;
          const avail = entry.data.slice(entry.pos, entry.pos + len);
          const encoded = encoder.encode(avail).subarray(0, len);
          bytes.set(encoded, ptr);
          entry.pos += encoded.length;
          total += encoded.length;
          if (encoded.length < len) break;
        }
      }

      view.setUint32(nreadPtr, total, true);
      return ERRNO_SUCCESS;
    },

    fd_close(fd: number): number {
      if (fd >= 0 && fd <= 2) return ERRNO_SUCCESS;
      if (!runtime.fds.has(fd)) return ERRNO_BADF;
      runtime.fds.delete(fd);
      return ERRNO_SUCCESS;
    },

    fd_seek(fd: number, offset: bigint, whence: number, newoffsetPtr: number): number {
      const entry = runtime.fds.get(fd);
      if (!entry) return ERRNO_BADF;
      const off = Number(offset);
      const next = whence === 0 ? off : whence === 1 ? entry.pos + off : entry.data.length + off;
      if (next < 0) return ERRNO_INVAL;
      entry.pos = next;
      const view = new DataView(getMemory().buffer);
      view.setBigUint64(newoffsetPtr, BigInt(next), true);
      return ERRNO_SUCCESS;
    },

    fd_fdstat_get(fd: number, statPtr: number): number {
      if (fd > 2 && !runtime.fds.has(fd)) return ERRNO_BADF;
      const view = new DataView(getMemory().buffer);
      const bytes = new Uint8Array(getMemory().buffer);
      bytes.fill(0, statPtr, statPtr + 24);
      view.setUint8(statPtr, fd <= 2 ? FILETYPE_CHARACTER_DEVICE : FILETYPE_REGULAR_FILE);
      return ERRNO_SUCCESS;
    },

    fd_prestat_get(_fd: number, _bufPtr: number): number {
      return ERRNO_BADF;
    },

    fd_prestat_dir_name(_fd: number, _pathPtr: number, _pathLen: number): number {
      return ERRNO_BADF;
    },

    clock_time_get(_clockId: number, _precision: bigint, timePtr: number): number {
      const tSec = options?.getTime ? options.getTime() : 0;
      const ns = BigInt(Math.max(0, Math.round(tSec * 1_000_000_000)));
      const view = new DataView(getMemory().buffer);
      view.setBigUint64(timePtr, ns, true);
      return ERRNO_SUCCESS;
    },

    clock_res_get(_clockId: number, resPtr: number): number {
      const view = new DataView(getMemory().buffer);
      view.setBigUint64(resPtr, 1000n, true);
      return ERRNO_SUCCESS;
    },

    random_get(bufPtr: number, bufLen: number): number {
      const bytes = new Uint8Array(getMemory().buffer);
      for (let i = 0; i < bufLen; i++) {
        bytes[bufPtr + i] = runtime.nextRandomByte();
      }
      return ERRNO_SUCCESS;
    },

    proc_exit(code: number): never {
      runtime.exited = true;
      runtime.exitCode = code | 0;
      throw new WasiExitError(code | 0);
    },

    args_sizes_get(argcPtr: number, argvBufSizePtr: number): number {
      const view = new DataView(getMemory().buffer);
      let totalBytes = 0;
      for (const a of argStrings) totalBytes += encoder.encode(a).length + 1;
      view.setUint32(argcPtr, argStrings.length, true);
      view.setUint32(argvBufSizePtr, totalBytes, true);
      return ERRNO_SUCCESS;
    },

    args_get(argvPtr: number, argvBufPtr: number): number {
      const mem = getMemory();
      const view = new DataView(mem.buffer);
      const bytes = new Uint8Array(mem.buffer);
      let cur = argvBufPtr;
      for (let i = 0; i < argStrings.length; i++) {
        view.setUint32(argvPtr + i * 4, cur, true);
        const enc = encoder.encode(argStrings[i]!);
        bytes.set(enc, cur);
        bytes[cur + enc.length] = 0;
        cur += enc.length + 1;
      }
      return ERRNO_SUCCESS;
    },

    environ_sizes_get(countPtr: number, bufSizePtr: number): number {
      const view = new DataView(getMemory().buffer);
      let totalBytes = 0;
      for (const e of envStrings) totalBytes += encoder.encode(e).length + 1;
      view.setUint32(countPtr, envStrings.length, true);
      view.setUint32(bufSizePtr, totalBytes, true);
      return ERRNO_SUCCESS;
    },

    environ_get(environPtr: number, environBufPtr: number): number {
      const mem = getMemory();
      const view = new DataView(mem.buffer);
      const bytes = new Uint8Array(mem.buffer);
      let cur = environBufPtr;
      for (let i = 0; i < envStrings.length; i++) {
        view.setUint32(environPtr + i * 4, cur, true);
        const enc = encoder.encode(envStrings[i]!);
        bytes.set(enc, cur);
        bytes[cur + enc.length] = 0;
        cur += enc.length + 1;
      }
      return ERRNO_SUCCESS;
    },

    sched_yield(): number {
      return ERRNO_SUCCESS;
    },
  };

  const simStubCtx = { time: options?.getTime ? options.getTime() : 0, dt: 0 };
  const env: Record<string, WebAssembly.ImportValue> = {
    sin: (x: number) => Math.sin(x),
    sinf: (x: number) => Math.fround(Math.sin(x)),
    cos: (x: number) => Math.cos(x),
    cosf: (x: number) => Math.fround(Math.cos(x)),
    tan: (x: number) => Math.tan(x),
    tanf: (x: number) => Math.fround(Math.tan(x)),
    asin: (x: number) => Math.asin(x),
    asinf: (x: number) => Math.fround(Math.asin(x)),
    acos: (x: number) => Math.acos(x),
    acosf: (x: number) => Math.fround(Math.acos(x)),
    atan: (x: number) => Math.atan(x),
    atanf: (x: number) => Math.fround(Math.atan(x)),
    atan2: (y: number, x: number) => Math.atan2(y, x),
    atan2f: (y: number, x: number) => Math.fround(Math.atan2(y, x)),
    sinh: (x: number) => Math.sinh(x),
    sinhf: (x: number) => Math.fround(Math.sinh(x)),
    cosh: (x: number) => Math.cosh(x),
    coshf: (x: number) => Math.fround(Math.cosh(x)),
    tanh: (x: number) => Math.tanh(x),
    tanhf: (x: number) => Math.fround(Math.tanh(x)),
    asinh: (x: number) => Math.asinh(x),
    acosh: (x: number) => Math.acosh(x),
    atanh: (x: number) => Math.atanh(x),
    exp: (x: number) => Math.exp(x),
    expf: (x: number) => Math.fround(Math.exp(x)),
    exp2: (x: number) => 2 ** x,
    exp2f: (x: number) => Math.fround(2 ** x),
    expm1: (x: number) => Math.expm1(x),
    log: (x: number) => Math.log(x),
    logf: (x: number) => Math.fround(Math.log(x)),
    log10: (x: number) => Math.log10(x),
    log10f: (x: number) => Math.fround(Math.log10(x)),
    log2: (x: number) => Math.log2(x),
    log2f: (x: number) => Math.fround(Math.log2(x)),
    log1p: (x: number) => Math.log1p(x),
    pow: (x: number, y: number) => Math.pow(x, y),
    powf: (x: number, y: number) => Math.fround(Math.pow(x, y)),
    sqrt: (x: number) => Math.sqrt(x),
    sqrtf: (x: number) => Math.fround(Math.sqrt(x)),
    cbrt: (x: number) => Math.cbrt(x),
    cbrtf: (x: number) => Math.fround(Math.cbrt(x)),
    hypot: (x: number, y: number) => Math.hypot(x, y),
    hypotf: (x: number, y: number) => Math.fround(Math.hypot(x, y)),
    fabs: (x: number) => Math.abs(x),
    fabsf: (x: number) => Math.fround(Math.abs(x)),
    fmod: (x: number, y: number) => x % y,
    fmodf: (x: number, y: number) => Math.fround(x % y),
    remainder: (x: number, y: number) => x - Math.round(x / y) * y,
    fma: (x: number, y: number, z: number) => x * y + z,
    fmaf: (x: number, y: number, z: number) => Math.fround(x * y + z),
    fmin: (x: number, y: number) => Math.min(x, y),
    fminf: (x: number, y: number) => Math.fround(Math.min(x, y)),
    fmax: (x: number, y: number) => Math.max(x, y),
    fmaxf: (x: number, y: number) => Math.fround(Math.max(x, y)),
    fdim: (x: number, y: number) => (x > y ? x - y : 0),
    floor: (x: number) => Math.floor(x),
    floorf: (x: number) => Math.fround(Math.floor(x)),
    ceil: (x: number) => Math.ceil(x),
    ceilf: (x: number) => Math.fround(Math.ceil(x)),
    trunc: (x: number) => Math.trunc(x),
    truncf: (x: number) => Math.fround(Math.trunc(x)),
    round: (x: number) => (x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5)),
    roundf: (x: number) => Math.fround(x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5)),
    lround: (x: number) => Math.round(x),
    rint: (x: number) => Math.round(x),
    copysign: (x: number, y: number) => Math.abs(x) * (y < 0 || Object.is(y, -0) ? -1 : 1),
    ldexp: (x: number, exp: number) => x * 2 ** (exp | 0),
    htons: (v: number) => Number(runtime.call("htons", [v], simStubCtx) ?? 0),
    htonl: (v: number) => Number(runtime.call("htonl", [v], simStubCtx) ?? 0),
    ntohs: (v: number) => Number(runtime.call("ntohs", [v], simStubCtx) ?? 0),
    ntohl: (v: number) => Number(runtime.call("ntohl", [v], simStubCtx) ?? 0),
    abort(): never {
      runtime.exited = true;
      runtime.exitCode = 134;
      throw new WasiExitError(134);
    },
    __ms_assert_fail(exprPtr: number): void {
      const mem = getMemory();
      const bytes = new Uint8Array(mem.buffer);
      let end = exprPtr;
      while (end < bytes.length && bytes[end] !== 0) end++;
      const exprText = decoder.decode(bytes.subarray(exprPtr, end)) || "condition";
      runtime.assertions.push(`Assertion failed (${exprText})`);
    },
    emscripten_notify_memory_growth(_index: number): void {},
  };

  return { wasi_snapshot_preview1: wasi, env };
}

/**
 * Instantiates and executes a WebAssembly binary wired to `CStdlibRuntime`
 * (`wasi_snapshot_preview1` + `env`), returning captured `stdout`, `stderr`,
 * `files`, and `exitCode`.
 */
export async function runWasmWithCLibc(
  wasmBytes: Uint8Array | ArrayBuffer,
  options?: RunWasmWithCLibcOptions,
): Promise<RunWasmWithCLibcResult> {
  const runtime = new CStdlibRuntime({
    stdin: options?.stdin,
    files: options?.files,
  });
  let instanceRef: WebAssembly.Instance | null = null;
  const fallbackMemory = new WebAssembly.Memory({ initial: 1 });
  const getMemory = (): WebAssembly.Memory => {
    const exported = instanceRef?.exports["memory"];
    return exported instanceof WebAssembly.Memory ? exported : fallbackMemory;
  };

  const imports = createCLibcWasmImports(runtime, getMemory, {
    getTime: options?.getTime ?? (() => options?.time ?? 0),
    args: options?.args,
    env: options?.env,
  });

  const bufferSource = wasmBytes instanceof Uint8Array ? (wasmBytes as BufferSource) : wasmBytes;
  const { instance } = await WebAssembly.instantiate(bufferSource, imports);
  instanceRef = instance;

  const entryName = options?.entry ?? (typeof instance.exports["_start"] === "function" ? "_start" : undefined);
  if (entryName && typeof instance.exports[entryName] === "function") {
    try {
      (instance.exports[entryName] as () => unknown)();
    } catch (err) {
      if (!(err instanceof WasiExitError)) {
        throw err;
      }
    }
  }

  return {
    instance,
    exports: instance.exports,
    runtime,
    exitCode: runtime.exitCode,
    stdout: [...runtime.stdout],
    stderr: [...runtime.stderr],
    files: Object.fromEntries(runtime.virtualFiles.entries()),
  };
}
