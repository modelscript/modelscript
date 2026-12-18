#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI Preview 1 (`wasi_snapshot_preview1`) + legacy bootstrap `env` host runtime
// for `native/` WASM modules: `node tools/host/run-wasm.mjs <module.wasm> [args...]`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const nativeRoot = path.resolve(import.meta.dirname, "..", "..");

export function createHostImports(getMem, cliArgs = [], opts = {}) {
  const onPrint = opts.onPrint || ((s) => process.stdout.write(s));
  const onEprint = opts.onEprint || ((s) => process.stderr.write(s));
  const onWriteFile = opts.onWriteFile || null;
  const onExit = opts.onExit || ((code) => process.exit(code | 0));

  const readUtf8 = (ptr, len) => Buffer.from(new Uint8Array(getMem().buffer, ptr >>> 0, len >>> 0)).toString("utf8");

  const writeBytes = (ptr, buf, maxLen) => {
    const n = Math.min(buf.length, maxLen >>> 0);
    new Uint8Array(getMem().buffer, ptr >>> 0, n).set(buf.subarray(0, n));
    return n;
  };

  // Relative reads resolve against cwd first, then the native/ root (e.g. packages/compiler/src-gen/*.tblb).
  const resolveReadPath = (p) => {
    if (fs.existsSync(p)) return p;
    const fallback = path.resolve(nativeRoot, p);
    return fs.existsSync(fallback) ? fallback : p;
  };

  // --- WASI Preview 1 (`wasi_snapshot_preview1`) ---
  const wasiArgv = ["msc", ...cliArgs].map((a) => Buffer.from(a + "\0", "utf8"));
  const wasiEnv = Object.entries(opts.env || process.env).map(([k, v]) => Buffer.from(`${k}=${v}\0`, "utf8"));
  const fds = new Map();
  let nextFd = 4;

  const wasi_snapshot_preview1 = {
    args_sizes_get(argcPtr, argvBufSizePtr) {
      const dv = new DataView(getMem().buffer);
      const total = wasiArgv.reduce((acc, b) => acc + b.length, 0);
      dv.setUint32(argcPtr >>> 0, wasiArgv.length, true);
      dv.setUint32(argvBufSizePtr >>> 0, total, true);
      return 0;
    },
    args_get(argvPtr, argvBufPtr) {
      const mem = new Uint8Array(getMem().buffer);
      const dv = new DataView(getMem().buffer);
      let off = argvBufPtr >>> 0;
      for (let i = 0; i < wasiArgv.length; i++) {
        dv.setUint32((argvPtr >>> 0) + i * 4, off, true);
        mem.set(wasiArgv[i], off);
        off += wasiArgv[i].length;
      }
      return 0;
    },
    path_open(_dirfd, _dirflags, pathPtr, pathLen, oflags, _rBase, _rInh, fdflags, outFdPtr) {
      const filePath = readUtf8(pathPtr, pathLen);
      const dv = new DataView(getMem().buffer);
      const isCreate = (oflags & 1) !== 0;
      const isTruncate = (oflags & 8) !== 0;
      const isAppend = (fdflags & 1) !== 0;
      if (isCreate) {
        const fd = nextFd++;
        // Writes are buffered and flushed on fd_close; keep existing bytes unless truncating.
        let initial = Buffer.alloc(0);
        if (!isTruncate) {
          try {
            initial = fs.readFileSync(filePath);
          } catch {
            /* new file */
          }
        }
        fds.set(fd, { mode: "w", filePath, chunks: initial.length ? [initial] : [], append: isAppend });
        dv.setUint32(outFdPtr >>> 0, fd, true);
        return 0;
      }
      try {
        const resolved = resolveReadPath(filePath);
        const st = fs.statSync(resolved);
        const fd = nextFd++;
        if (st.isDirectory()) {
          const entries = fs
            .readdirSync(resolved, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name));
          fds.set(fd, { mode: "dir", entries });
        } else {
          const buf = fs.readFileSync(resolved);
          fds.set(fd, { mode: "r", buf, pos: 0 });
        }
        dv.setUint32(outFdPtr >>> 0, fd, true);
        return 0;
      } catch {
        return 44; // WASI ENOENT
      }
    },
    fd_read(fd, iovsPtr, iovsLen, nreadPtr) {
      const entry = fds.get(fd);
      if (!entry || entry.mode !== "r") return 8; // EBADF
      const mem = new Uint8Array(getMem().buffer);
      const dv = new DataView(getMem().buffer);
      let total = 0;
      for (let i = 0; i < iovsLen >>> 0; i++) {
        const ptr = dv.getUint32((iovsPtr >>> 0) + i * 8, true);
        const len = dv.getUint32((iovsPtr >>> 0) + i * 8 + 4, true);
        const avail = Math.min(len, entry.buf.length - entry.pos);
        if (avail > 0) {
          mem.set(entry.buf.subarray(entry.pos, entry.pos + avail), ptr);
          entry.pos += avail;
          total += avail;
        }
      }
      dv.setUint32(nreadPtr >>> 0, total, true);
      return 0;
    },
    fd_write(fd, iovsPtr, iovsLen, nwrittenPtr) {
      const mem = new Uint8Array(getMem().buffer);
      const dv = new DataView(getMem().buffer);
      let total = 0;
      for (let i = 0; i < iovsLen >>> 0; i++) {
        const ptr = dv.getUint32((iovsPtr >>> 0) + i * 8, true);
        const len = dv.getUint32((iovsPtr >>> 0) + i * 8 + 4, true);
        const slice = Buffer.from(mem.subarray(ptr, ptr + len));
        if (fd === 1) onPrint(slice.toString("utf8"));
        else if (fd === 2) onEprint(slice.toString("utf8"));
        else {
          const entry = fds.get(fd);
          if (!entry || entry.mode !== "w") return 8;
          entry.chunks.push(slice);
        }
        total += len;
      }
      dv.setUint32(nwrittenPtr >>> 0, total, true);
      return 0;
    },
    fd_close(fd) {
      const entry = fds.get(fd);
      if (!entry) return 8;
      fds.delete(fd);
      if (entry.mode === "w") {
        const data = Buffer.concat(entry.chunks);
        if (onWriteFile) {
          onWriteFile(entry.filePath, data);
        } else {
          fs.mkdirSync(path.dirname(entry.filePath), { recursive: true });
          fs.writeFileSync(entry.filePath, data);
        }
      }
      return 0;
    },
    fd_readdir(fd, bufPtr, bufLen, cookie, bufUsedPtr) {
      const entry = fds.get(fd);
      if (!entry || entry.mode !== "dir") return 8; // EBADF
      const mem = new Uint8Array(getMem().buffer);
      const dv = new DataView(getMem().buffer);
      const base = bufPtr >>> 0;
      const cap = bufLen >>> 0;
      let used = 0;
      for (let i = Number(cookie); i < entry.entries.length; i++) {
        const d = entry.entries[i];
        const nameBytes = Buffer.from(d.name, "utf8");
        const recSize = 24 + nameBytes.length;
        if (used + recSize > cap) break;
        dv.setBigUint64(base + used, BigInt(i + 1), true); // d_next
        dv.setBigUint64(base + used + 8, 0n, true); // d_ino
        dv.setUint32(base + used + 16, nameBytes.length, true); // d_namlen
        dv.setUint8(base + used + 20, d.isDirectory() ? 3 : 4); // d_type
        mem.set(nameBytes, base + used + 24);
        used += recSize;
      }
      dv.setUint32(bufUsedPtr >>> 0, used, true);
      return 0;
    },
    fd_seek(fd, offset, whence, newOffsetPtr) {
      const entry = fds.get(fd);
      if (!entry || entry.mode !== "r") return 8; // EBADF (write handles are append-only in this mock)
      const off = Number(offset);
      const base = whence === 0 ? 0 : whence === 1 ? entry.pos : entry.buf.length;
      const next = base + off;
      if (next < 0) return 28; // EINVAL
      entry.pos = next;
      new DataView(getMem().buffer).setBigUint64(newOffsetPtr >>> 0, BigInt(next), true);
      return 0;
    },
    path_filestat_get(_dirfd, _flags, pathPtr, pathLen, outPtr) {
      try {
        const st = fs.statSync(resolveReadPath(readUtf8(pathPtr, pathLen)));
        const dv = new DataView(getMem().buffer);
        const base = outPtr >>> 0;
        for (let i = 0; i < 64; i += 8) dv.setBigUint64(base + i, 0n, true);
        dv.setUint8(base + 16, st.isDirectory() ? 3 : 4);
        dv.setBigUint64(base + 32, BigInt(st.size), true);
        return 0;
      } catch {
        return 44;
      }
    },
    path_unlink_file(_dirfd, pathPtr, pathLen) {
      try {
        fs.unlinkSync(readUtf8(pathPtr, pathLen));
        return 0;
      } catch {
        return 44;
      }
    },
    path_create_directory(_dirfd, pathPtr, pathLen) {
      const p = readUtf8(pathPtr, pathLen);
      if (fs.existsSync(p)) return 20; // EEXIST
      try {
        fs.mkdirSync(p);
        return 0;
      } catch {
        return 44;
      }
    },
    path_remove_directory(_dirfd, pathPtr, pathLen) {
      try {
        fs.rmdirSync(readUtf8(pathPtr, pathLen));
        return 0;
      } catch {
        return 44;
      }
    },
    clock_time_get(id, _precision, outPtr) {
      const dv = new DataView(getMem().buffer);
      const ns = id === 0 ? BigInt(Date.now()) * 1000000n : process.hrtime.bigint();
      dv.setBigUint64(outPtr >>> 0, ns, true);
      return 0;
    },
    random_get(bufPtr, len) {
      const bytes = new Uint8Array(getMem().buffer, bufPtr >>> 0, len >>> 0);
      globalThis.crypto.getRandomValues(bytes);
      return 0;
    },
    environ_sizes_get(countPtr, sizePtr) {
      const dv = new DataView(getMem().buffer);
      dv.setUint32(countPtr >>> 0, wasiEnv.length, true);
      dv.setUint32(
        sizePtr >>> 0,
        wasiEnv.reduce((acc, b) => acc + b.length, 0),
        true,
      );
      return 0;
    },
    environ_get(environPtr, bufPtr) {
      const mem = new Uint8Array(getMem().buffer);
      const dv = new DataView(getMem().buffer);
      let off = bufPtr >>> 0;
      for (let i = 0; i < wasiEnv.length; i++) {
        dv.setUint32((environPtr >>> 0) + i * 4, off, true);
        mem.set(wasiEnv[i], off);
        off += wasiEnv[i].length;
      }
      return 0;
    },
    // Sockets are not available in the in-process host: report ENOSYS (52).
    sock_accept() {
      return 52;
    },
    sock_recv() {
      return 52;
    },
    sock_send() {
      return 52;
    },
    sock_shutdown() {
      return 52;
    },
    proc_exit(code) {
      onExit(code | 0);
    },
  };

  // --- Legacy `env` imports (for tools/bootstrap `bootstrap.wasm` and `abort`) ---
  const env = {
    abort(_m, _f, line, col) {
      onEprint(`WASM abort at ${line}:${col}\n`);
      onExit(1);
    },
    host_print(ptr, len) {
      onPrint(readUtf8(ptr, len));
    },
    host_eprint(ptr, len) {
      onEprint(readUtf8(ptr, len));
    },
    host_read_file(pathPtr, pathLen, outPtr, maxLen) {
      try {
        const data = fs.readFileSync(resolveReadPath(readUtf8(pathPtr, pathLen)));
        if (data.length > maxLen >>> 0) return -2;
        return writeBytes(outPtr, data, maxLen);
      } catch {
        return -1;
      }
    },
    host_write_file(pathPtr, pathLen, dataPtr, dataLen) {
      try {
        const filePath = readUtf8(pathPtr, pathLen);
        const bytes = new Uint8Array(getMem().buffer, dataPtr >>> 0, dataLen >>> 0);
        if (onWriteFile) return onWriteFile(filePath, Buffer.from(bytes));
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
      const arg = cliArgs[index | 0];
      if (arg === undefined) return -1;
      return writeBytes(outPtr, Buffer.from(arg, "utf8"), maxLen);
    },
    host_exit(code) {
      onExit(code | 0);
    },
    host_thread_id() {
      return 0;
    },
    host_thread_spawn() {
      return -1;
    },
  };

  return { env, wasi_snapshot_preview1 };
}

// Instantiates a WASM file and runs its `main()` (or `_start()`); returns the exit code.
export async function runWasmFile(wasmPath, cliArgs) {
  let mem = null;
  const imports = createHostImports(() => mem, cliArgs);
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), imports);
  mem = instance.exports.memory;
  if (typeof instance.exports.main === "function") return instance.exports.main() | 0;
  if (typeof instance.exports._start === "function") {
    instance.exports._start();
    return 0;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , wasmArg, ...cliArgs] = process.argv;
  if (!wasmArg) {
    console.error("Usage: node tools/host/run-wasm.mjs <module.wasm> [args...]");
    process.exit(1);
  }
  process.exit(await runWasmFile(path.resolve(wasmArg), cliArgs));
}
