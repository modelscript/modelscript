#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI Preview 1 (`wasi_snapshot_preview1`) + legacy bootstrap `env` host runtime
// for `native/` WASM modules: `node tools/host/run-wasm.mjs <module.wasm> [args...]`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

export const nativeRoot = path.resolve(import.meta.dirname, "..", "..");

function readUleb128(bytes, state) {
  let result = 0;
  let shift = 0;
  while (state.off < bytes.length) {
    const b = bytes[state.off++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return result >>> 0;
}

// Parses the WASM Import Section (id 2) to extract declared limits for `env.memory`.
export function parseImportedMemory(wasmBytes) {
  const bytes = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
  if (bytes.length < 8) return null;
  const st = { off: 8 };
  while (st.off < bytes.length) {
    const secId = bytes[st.off++];
    const secLen = readUleb128(bytes, st);
    const secEnd = st.off + secLen;
    if (secId === 2) {
      const count = readUleb128(bytes, st);
      for (let i = 0; i < count && st.off < secEnd; i++) {
        const modLen = readUleb128(bytes, st);
        const modName = Buffer.from(bytes.subarray(st.off, st.off + modLen)).toString("utf8");
        st.off += modLen;
        const fieldLen = readUleb128(bytes, st);
        const fieldName = Buffer.from(bytes.subarray(st.off, st.off + fieldLen)).toString("utf8");
        st.off += fieldLen;
        const kind = bytes[st.off++];
        if (kind === 0x00) {
          readUleb128(bytes, st); // type idx
        } else if (kind === 0x01) {
          st.off += 1; // elemtype
          const flags = bytes[st.off++];
          readUleb128(bytes, st);
          if (flags & 1) readUleb128(bytes, st);
        } else if (kind === 0x02) {
          const flags = bytes[st.off++];
          const min = readUleb128(bytes, st);
          const hasMax = (flags & 1) !== 0;
          const max = hasMax ? readUleb128(bytes, st) : undefined;
          const shared = (flags & 2) !== 0;
          if (modName === "env" && fieldName === "memory") {
            return { initial: min, maximum: max, shared };
          }
        } else if (kind === 0x03) {
          st.off += 2; // valtype + mut
        }
      }
      return null;
    }
    st.off = secEnd;
  }
  return null;
}

// If `mod` imports `env.memory`, allocates a matching `WebAssembly.Memory` (shared when declared shared).
export function createImportedMemory(wasmBytes, mod) {
  const memImport = WebAssembly.Module.imports(mod).find(
    (imp) => imp.module === "env" && imp.name === "memory" && imp.kind === "memory",
  );
  if (!memImport) return null;
  const spec = parseImportedMemory(wasmBytes) || { initial: 64, maximum: 4096, shared: true };
  if (spec.shared) {
    const maximum = spec.maximum !== undefined ? spec.maximum : 4096;
    const initial = Math.min(Math.max(spec.initial, 64), maximum);
    return new WebAssembly.Memory({ initial, maximum, shared: true });
  }
  const opts = { initial: Math.max(spec.initial, 16) };
  if (spec.maximum !== undefined) opts.maximum = spec.maximum;
  return new WebAssembly.Memory(opts);
}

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
    path_filestat_get(_dirfd, flags, pathPtr, pathLen, outPtr) {
      try {
        const p = resolveReadPath(readUtf8(pathPtr, pathLen));
        const st = flags & 1 ? fs.statSync(p) : fs.lstatSync(p);
        const dv = new DataView(getMem().buffer);
        const base = outPtr >>> 0;
        for (let i = 0; i < 64; i += 8) dv.setBigUint64(base + i, 0n, true);
        const kind = st.isSymbolicLink() ? 7 : st.isDirectory() ? 3 : 4;
        dv.setUint8(base + 16, kind);
        dv.setBigUint64(base + 32, BigInt(st.size), true);
        dv.setBigUint64(base + 40, BigInt(Math.floor(st.atimeMs)) * 1000000n, true);
        dv.setBigUint64(base + 48, BigInt(Math.floor(st.mtimeMs)) * 1000000n, true);
        dv.setBigUint64(base + 56, BigInt(Math.floor(st.ctimeMs)) * 1000000n, true);
        return 0;
      } catch {
        return 44;
      }
    },
    path_rename(_oldDirfd, oldPtr, oldLen, _newDirfd, newPtr, newLen) {
      try {
        fs.renameSync(readUtf8(oldPtr, oldLen), readUtf8(newPtr, newLen));
        return 0;
      } catch {
        return 44;
      }
    },
    fd_filestat_set_size(fd, size) {
      const entry = fds.get(fd);
      if (!entry || entry.mode !== "w") return 8;
      const targetLen = Number(size);
      if (targetLen < 0) return 28;
      const current = Buffer.concat(entry.chunks);
      if (targetLen <= current.length) {
        entry.chunks = [current.subarray(0, targetLen)];
      } else {
        const padded = Buffer.alloc(targetLen);
        current.copy(padded);
        entry.chunks = [padded];
      }
      return 0;
    },
    path_symlink(targetPtr, targetLen, _dirfd, linkPtr, linkLen) {
      try {
        fs.symlinkSync(readUtf8(targetPtr, targetLen), readUtf8(linkPtr, linkLen));
        return 0;
      } catch {
        return 44;
      }
    },
    path_readlink(_dirfd, pathPtr, pathLen, bufPtr, bufLen, bufUsedPtr) {
      try {
        const target = Buffer.from(fs.readlinkSync(readUtf8(pathPtr, pathLen)), "utf8");
        const n = Math.min(target.length, bufLen >>> 0);
        new Uint8Array(getMem().buffer).set(target.subarray(0, n), bufPtr >>> 0);
        new DataView(getMem().buffer).setUint32(bufUsedPtr >>> 0, n, true);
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
      const buf = getMem().buffer;
      const total = len >>> 0;
      const base = bufPtr >>> 0;
      const isShared = typeof SharedArrayBuffer !== "undefined" && buf instanceof SharedArrayBuffer;
      const CHUNK = 65536;
      if (isShared) {
        const dst = new Uint8Array(buf);
        const tmp = new Uint8Array(Math.min(total, CHUNK));
        for (let off = 0; off < total; off += CHUNK) {
          const n = Math.min(CHUNK, total - off);
          const slice = n === tmp.length ? tmp : tmp.subarray(0, n);
          globalThis.crypto.getRandomValues(slice);
          dst.set(slice, base + off);
        }
      } else {
        for (let off = 0; off < total; off += CHUNK) {
          const n = Math.min(CHUNK, total - off);
          globalThis.crypto.getRandomValues(new Uint8Array(buf, base + off, n));
        }
      }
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
    poll_oneoff(_inPtr, _outPtr, _nsubs, neventsPtr) {
      if (neventsPtr >>> 0) {
        new DataView(getMem().buffer).setUint32(neventsPtr >>> 0, 0, true);
      }
      return 52;
    },
    proc_exit(code) {
      onExit(code | 0);
    },
  };

  // --- Threading & Legacy `env` imports (for tools/bootstrap `bootstrap.wasm`, `--shared-memory`, and `abort`) ---
  const threadId = (opts.threadId ?? 0) | 0;
  const activeWorkers = opts.activeWorkers || null;
  let threadDone = opts.threadDone || null;
  const fuzzSchedule = opts.fuzzSchedule && opts.fuzzSchedule.enabled ? opts.fuzzSchedule : null;
  let fuzzState = ((fuzzSchedule ? fuzzSchedule.seed : 0) ^ (threadId * 0x9e3779b9)) >>> 0;
  if (fuzzSchedule && fuzzState === 0) fuzzState = 0x6d2b79f5;
  const fuzzNext = () => {
    let x = fuzzState;
    x ^= (x << 13) >>> 0;
    x ^= x >>> 17;
    x ^= (x << 5) >>> 0;
    fuzzState = x >>> 0;
    return fuzzState;
  };
  const fuzzJitter = () => {
    if (!fuzzSchedule) return;
    const spins = fuzzNext() % 64;
    let sink = 0;
    for (let k = 0; k < spins; k++) sink = (sink + k) | 0;
    return sink;
  };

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
    // Portable socket PAL stubs (WASI Preview 1 has no connect/bind/UDP): report -ENOSYS (-52).
    ms_net_tcp_connect() {
      return -52;
    },
    ms_net_tcp_bind() {
      return -52;
    },
    ms_net_local_port() {
      return -52;
    },
    ms_net_udp_bind() {
      return -52;
    },
    ms_net_udp_send_to() {
      return -52;
    },
    ms_net_udp_recv_from() {
      return -52;
    },
    ms_net_resolve_ipv4(hostPtr, hostLen) {
      const host = readUtf8(hostPtr, hostLen);
      if (host === "localhost") return 0x7f000001n;
      const parts = host.split(".");
      if (parts.length === 4) {
        let out = 0;
        for (let i = 0; i < 4; i++) {
          if (!/^\d+$/.test(parts[i])) return -52n;
          const v = Number(parts[i]);
          if (v < 0 || v > 255) return -52n;
          out = ((out << 8) | v) >>> 0;
        }
        return BigInt(out);
      }
      return -52n;
    },
    ms_posix_errno() {
      return 38;
    },
    ms_posix_readdir() {
      return -38;
    },
    ms_posix_environ_count() {
      return 0;
    },
    ms_posix_environ_get() {
      return -1;
    },
    ms_posix_args_count() {
      return 0;
    },
    ms_posix_args_get() {
      return 0;
    },
    ms_posix_spawn() {
      return -38;
    },
    ms_posix_spawn_io() {
      return -38;
    },
    ms_posix_spawn_piped() {
      return -38;
    },
    ms_posix_kill() {
      return -38;
    },
    ms_posix_try_waitpid() {
      return -38;
    },
    ms_posix_waitpid() {
      return -38;
    },
    ms_posix_epoll_create() {
      return -38;
    },
    ms_posix_epoll_ctl() {
      return -38;
    },
    ms_posix_epoll_wait() {
      return -38;
    },
    ms_posix_shm_alloc() {
      return -38;
    },
    ms_posix_shm_write() {
      return -38;
    },
    ms_posix_shm_read() {
      return -38;
    },
    ms_posix_shm_close() {
      return -38;
    },
    ms_native_fiber_supported() {
      return 0;
    },
    ms_native_fiber_create() {
      return -38;
    },
    ms_native_fiber_resume() {
      return -38;
    },
    ms_native_fiber_yield() {},
    ms_native_fiber_destroy() {},
    ms_posix_self_exe() {
      return -38;
    },
    ms_posix_cpu_count() {
      return 1;
    },
    host_thread_id() {
      return threadId;
    },
    host_thread_yield() {
      fuzzJitter();
    },
    host_thread_spawn(fnTableIdx, argPtr) {
      fuzzJitter();
      const mod = opts.wasmModule;
      const sharedMem = opts.sharedMemory;
      if (
        !mod ||
        !sharedMem ||
        !(typeof SharedArrayBuffer !== "undefined" && sharedMem.buffer instanceof SharedArrayBuffer)
      ) {
        return -1;
      }
      if (!threadDone) {
        threadDone = new Int32Array(new SharedArrayBuffer(64 * 4));
      }
      // Recycle free slots in 1..63 (0 = free, 1 = running, 2 = exited, 3 = joining)
      let tid = -1;
      for (let slot = 1; slot < threadDone.length; slot++) {
        if (Atomics.compareExchange(threadDone, slot, 0, 1) === 0) {
          tid = slot;
          break;
        }
      }
      if (tid <= 0) {
        return -1;
      }
      const workerCode = `
        import { workerData } from "node:worker_threads";
        import { createHostImports } from ${JSON.stringify(import.meta.url)};
        const { wasmModule, memory, tid, fnTableIdx, argPtr, threadDone, fuzzSchedule } = workerData;
        try {
          const imports = createHostImports(() => memory, [], {
            sharedMemory: memory,
            threadId: tid,
            wasmModule,
            threadDone,
            fuzzSchedule,
          });
          const instance = new WebAssembly.Instance(wasmModule, imports);
          const tbl = instance.exports.__indirect_function_table;
          const fn = tbl && tbl.get(fnTableIdx);
          if (typeof fn === "function") fn(argPtr);
        } finally {
          Atomics.store(threadDone, tid, 2);
          Atomics.notify(threadDone, tid);
        }
      `;
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: {
          wasmModule: mod,
          memory: sharedMem,
          tid,
          fnTableIdx: fnTableIdx | 0,
          argPtr: argPtr | 0,
          threadDone,
          fuzzSchedule,
        },
      });
      if (activeWorkers) activeWorkers.set(tid, worker);
      return tid;
    },
    host_thread_join(tid) {
      fuzzJitter();
      const id = tid | 0;
      if (!threadDone || id <= 0 || id >= threadDone.length) return -1;
      while (true) {
        const st = Atomics.load(threadDone, id);
        if (st === 0 || st === 3) return -1;
        if (st === 2) {
          if (Atomics.compareExchange(threadDone, id, 2, 3) !== 2) return -1;
          const w = activeWorkers ? activeWorkers.get(id) : null;
          if (w) {
            activeWorkers.delete(id);
            w.terminate();
          }
          Atomics.store(threadDone, id, 0);
          return 0;
        }
        Atomics.wait(threadDone, id, 1, 50);
      }
    },
  };
  if (opts.sharedMemory) {
    env.memory = opts.sharedMemory;
  }

  const dl = {
    dlopen: () => 0,
    dlsym: () => 0,
    dlclose: () => 0,
    dlcall0_i32: () => 0,
    dlcall1_i32: () => 0,
    dlcall2_i32: () => 0,
    dlcall1_f64: () => 0.0,
    dlcall2_f64: () => 0.0,
    dlcall1_ptr_i32: () => 0,
    dlcall0_void: () => {},
    dlcall1_void: () => {},
  };
  return { env, wasi_snapshot_preview1, dl };
}

// Instantiates a WASM file and runs its `main()` (or `_start()`); returns the exit code.
export async function runWasmFile(wasmPath, cliArgs) {
  const wasmBytes = fs.readFileSync(wasmPath);
  const mod = await WebAssembly.compile(wasmBytes);
  const sharedMem = createImportedMemory(wasmBytes, mod);
  let mem = sharedMem;
  const activeWorkers = new Map();
  const imports = createHostImports(() => mem, cliArgs, {
    sharedMemory: sharedMem,
    wasmModule: mod,
    activeWorkers,
  });
  const instance = await WebAssembly.instantiate(mod, imports);
  mem = sharedMem || instance.exports.memory;
  try {
    if (typeof instance.exports.main === "function") return instance.exports.main() | 0;
    if (typeof instance.exports._start === "function") {
      instance.exports._start();
      return 0;
    }
    return 0;
  } finally {
    for (const w of activeWorkers.values()) w.terminate();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , wasmArg, ...cliArgs] = process.argv;
  if (!wasmArg) {
    console.error("Usage: node tools/host/run-wasm.mjs <module.wasm> [args...]");
    process.exit(1);
  }
  process.exit(await runWasmFile(path.resolve(wasmArg), cliArgs));
}
