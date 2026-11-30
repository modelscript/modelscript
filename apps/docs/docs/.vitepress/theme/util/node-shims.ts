// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Browser-compatible polyfill stubs for Node.js built-ins in VitePress client bundle.
 */

// --- path ---
export const sep = "/";
export const delimiter = ":";
export const basename = (p: string, ext?: string): string => {
  const seg =
    String(p ?? "")
      .replace(/\\/g, "/")
      .split("/")
      .pop() || "";
  if (ext && seg.endsWith(ext)) return seg.slice(0, -ext.length);
  return seg;
};
export const dirname = (p: string): string => {
  const parts = String(p ?? "")
    .replace(/\\/g, "/")
    .split("/");
  parts.pop();
  return parts.join("/") || ".";
};
export const extname = (p: string): string => {
  const b = basename(p);
  const idx = b.lastIndexOf(".");
  return idx > 0 ? b.slice(idx) : "";
};
export const isAbsolute = (p: string): boolean => String(p ?? "").startsWith("/");
export const join = (...args: string[]): string => args.filter(Boolean).join("/").replace(/\/+/g, "/");
export const normalize = (p: string): string => p;
export const relative = (_from: string, to: string): string => to;
export const resolve = (...args: string[]): string => {
  let res = "";
  for (const a of args) {
    if (!a) continue;
    if (a.startsWith("/")) res = a;
    else res = res ? `${res}/${a}` : a;
  }
  return res || "/";
};

export const posix = {
  sep,
  delimiter,
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
};

export const win32 = posix;

// --- url ---
export const fileURLToPath = (u: string | URL): string => {
  const s = typeof u === "string" ? u : (u?.href ?? "");
  return s.replace(/^file:\/\//, "");
};
export const pathToFileURL = (p: string): URL => new URL(`file://${p}`);

// --- fs ---
export const existsSync = (_path: unknown): boolean => false;
export const readFileSync = (_path: unknown, _enc?: unknown): string => "";
export const readdirSync = (_path: unknown): string[] => [];
export const writeFileSync = (): void => {};
export const appendFileSync = (): void => {};
export const unlinkSync = (): void => {};
export const rmdirSync = (): void => {};
export const rmSync = (): void => {};
export const copyFileSync = (): void => {};
export const renameSync = (): void => {};
export const accessSync = (): void => {};
export const chmodSync = (): void => {};
export const realpathSync = (p: string): string => p;
export const openSync = (): number => 0;
export const closeSync = (): void => {};
export const statSync = (): any => ({ isFile: () => true, isDirectory: () => false, size: 0 });
export const lstatSync = statSync;
export const mkdirSync = (): void => {};
export const createReadStream = (): any => ({ pipe: () => {} });
export const createWriteStream = (): any => ({ write: () => {}, end: () => {} });
export const constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 };
export const promises = {
  readFile: async () => "",
  writeFile: async () => {},
  readdir: async () => [],
  stat: async () => statSync(),
  mkdir: async () => {},
  unlink: async () => {},
  rm: async () => {},
  mkdtemp: async (prefix: string) => `${prefix}mock`,
};

// --- child_process ---
export const exec = (_cmd?: any, _opts?: any, cb?: any): any => {
  const fn = typeof _opts === "function" ? _opts : cb;
  if (typeof fn === "function") fn(null, "", "");
  return { on: () => {}, stdout: { on: () => {} }, stderr: { on: () => {} }, kill: () => {} };
};
export const execFile = (_file?: any, _args?: any, _opts?: any, cb?: any): any => {
  const fn = typeof _args === "function" ? _args : typeof _opts === "function" ? _opts : cb;
  if (typeof fn === "function") fn(null, "", "");
  return { on: () => {}, stdout: { on: () => {} }, stderr: { on: () => {} }, kill: () => {} };
};
export const execSync = (): string => "";
export const execFileSync = (): string => "";
export const spawnSync = (): { status: number; stdout: string; stderr: string } => ({
  status: 1,
  stdout: "",
  stderr: "",
});
export const spawn = (): any => ({ on: () => {}, stdout: { on: () => {} }, stderr: { on: () => {} }, kill: () => {} });
export const fork = (): any => ({ on: () => {} });

// --- readline ---
export const createInterface = (): any => {
  const rl: any = {
    on: () => rl,
    once: () => rl,
    emit: () => false,
    close: () => {},
    pause: () => {},
    resume: () => {},
    write: () => {},
    question: (_q: string, cb: (ans: string) => void) => cb(""),
    [Symbol.asyncIterator]: async function* () {},
  };
  return rl;
};
export const clearLine = (): boolean => true;
export const clearScreenDown = (): boolean => true;
export const cursorTo = (): boolean => true;
export const moveCursor = (): boolean => true;
export const readline = {
  createInterface,
  clearLine,
  clearScreenDown,
  cursorTo,
  moveCursor,
  promises: { createInterface },
};

// --- zlib ---
export const inflateRawSync = (buf: Uint8Array | string): Uint8Array =>
  typeof buf === "string" ? new TextEncoder().encode(buf) : buf;
export const deflateRawSync = (buf: Uint8Array | string): Uint8Array =>
  typeof buf === "string" ? new TextEncoder().encode(buf) : buf;
export const gzipSync = (buf: Uint8Array | string): Uint8Array =>
  typeof buf === "string" ? new TextEncoder().encode(buf) : buf;
export const gunzipSync = (buf: Uint8Array | string): Uint8Array =>
  typeof buf === "string" ? new TextEncoder().encode(buf) : buf;
export const inflateSync = inflateRawSync;
export const deflateSync = deflateRawSync;
export const zlib = { inflateRawSync, deflateRawSync, gzipSync, gunzipSync, inflateSync, deflateSync };

// --- assert ---
export const ok = (val: unknown, msg?: string): void => {
  if (!val) throw new Error(msg || "Assertion failed");
};
export const strictEqual = (): void => {};
export const deepStrictEqual = (): void => {};
export const assert = Object.assign(ok, { ok, strictEqual, deepStrictEqual });

// --- vm ---
export const runInNewContext = (): unknown => undefined;
export const runInThisContext = (): unknown => undefined;
export const createContext = (ctx: unknown = {}): unknown => ctx;
export const vm = { runInNewContext, runInThisContext, createContext };

// --- net ---
export const createConnection = (): any => ({ on: () => {}, write: () => {}, end: () => {}, destroy: () => {} });
export const connect = createConnection;
export const net = { createConnection, connect };

// --- events ---
export class EventEmitter {
  private _events: Record<string, ((...args: unknown[]) => void)[]> = {};
  on(event: string, listener: (...args: unknown[]) => void) {
    (this._events[event] = this._events[event] || []).push(listener);
    return this;
  }
  once(event: string, listener: (...args: unknown[]) => void) {
    const g = (...args: unknown[]) => {
      this.off(event, g);
      listener.apply(this, args);
    };
    return this.on(event, g);
  }
  off(event: string, listener: (...args: unknown[]) => void) {
    const list = this._events[event];
    if (list) this._events[event] = list.filter((l) => l !== listener);
    return this;
  }
  removeListener(event: string, listener: (...args: unknown[]) => void) {
    return this.off(event, listener);
  }
  emit(event: string, ...args: unknown[]) {
    const list = this._events[event];
    if (!list) return false;
    for (const fn of [...list]) fn.apply(this, args);
    return true;
  }
  removeAllListeners(event?: string) {
    if (event) Reflect.deleteProperty(this._events, event);
    else this._events = {};
    return this;
  }
}

// --- os ---
export const tmpdir = (): string => "/tmp";
export const platform = (): string => "browser";
export const arch = (): string => "wasm";
export const homedir = (): string => "/home";
export const cpus = (): any[] => [{ model: "Browser Virtual Core", speed: 2000 }];
export const release = (): string => "1.0.0";
export const endianness = (): string => "LE";
export const EOL = "\n";

// --- crypto ---
export const randomUUID = (): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "00000000-0000-4000-8000-000000000000";
};
export const randomBytes = (size: number): Uint8Array => {
  const arr = new Uint8Array(size);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(arr);
  }
  return arr;
};
export const createHash = (): any => {
  let _buf = "";
  return {
    update: (data: unknown) => {
      _buf += String(data);
      return this;
    },
    digest: (enc?: string) => (enc === "hex" ? "0".repeat(64) : new Uint8Array(32)),
  };
};
export const createHmac = createHash;
export const sign = (): Uint8Array => new Uint8Array(0);
export const verify = (): boolean => false;
export const generateKeyPairSync = (): any => ({ publicKey: "", privateKey: "" });
export const createPrivateKey = (k: unknown): unknown => k;
export const createPublicKey = (k: unknown): unknown => k;

// --- http ---
export const createServer = (): any => ({ listen: () => {}, close: () => {} });
export const request = (): any => ({ on: () => {}, end: () => {} });
export const get = request;
export const Agent = class {};

// --- module ---
export const createRequire = (): any => Object.assign(() => ({}), { resolve: (id: string) => id });
export const builtinModules: string[] = [];
export const isBuiltin = (): boolean => false;
export const module = { builtinModules, isBuiltin, createRequire };

// --- worker_threads ---
export const isMainThread = true;
export const parentPort = null;
export const workerData = undefined;
export class Worker {
  postMessage() {}
  on() {}
  terminate() {}
}

// --- tty ---
export const isatty = (): boolean => false;

const defaultExport = {
  // path
  sep,
  delimiter,
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
  posix,
  win32,
  // url
  fileURLToPath,
  pathToFileURL,
  // fs
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  appendFileSync,
  unlinkSync,
  rmdirSync,
  rmSync,
  copyFileSync,
  renameSync,
  accessSync,
  chmodSync,
  realpathSync,
  openSync,
  closeSync,
  statSync,
  lstatSync,
  mkdirSync,
  createReadStream,
  createWriteStream,
  constants,
  promises,
  // child_process
  exec,
  execFile,
  execSync,
  execFileSync,
  spawnSync,
  spawn,
  fork,
  // readline & zlib & assert & vm & net & events
  createInterface,
  clearLine,
  clearScreenDown,
  cursorTo,
  moveCursor,
  readline,
  inflateRawSync,
  deflateRawSync,
  gzipSync,
  gunzipSync,
  inflateSync,
  deflateSync,
  zlib,
  ok,
  strictEqual,
  deepStrictEqual,
  assert,
  runInNewContext,
  runInThisContext,
  createContext,
  vm,
  createConnection,
  connect,
  net,
  EventEmitter,
  // os
  tmpdir,
  platform,
  arch,
  homedir,
  cpus,
  release,
  endianness,
  EOL,
  // crypto
  randomUUID,
  randomBytes,
  createHash,
  createHmac,
  sign,
  verify,
  generateKeyPairSync,
  createPrivateKey,
  createPublicKey,
  // http
  createServer,
  request,
  get,
  Agent,
  // module
  createRequire,
  builtinModules,
  isBuiltin,
  module,
  // worker_threads
  isMainThread,
  parentPort,
  workerData,
  Worker,
  // tty
  isatty,
};

export default defaultExport;
