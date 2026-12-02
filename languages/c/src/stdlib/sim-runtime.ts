// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Deterministic C11 + POSIX Runtime for the ModelScript C Simulator (`step-compiler.ts`).
 *
 * Implements the standard library functions declared in `languages/c/stdlib/include/**`
 * in a browser-safe, zero-I/O, deterministic sandbox per simulation run.
 */

export type CSimValue = number | boolean | string;

export interface CSimHeapBlock {
  elements: Float64Array;
  byteLength: number;
  text?: string | undefined;
}

export interface CSimFdState {
  data: string;
  pos: number;
}

export interface CSimFileStream {
  path: string;
  mode: string;
  pos: number;
  eof: boolean;
  error: boolean;
}

export interface CSimRuntimeContext {
  time: number;
  dt: number;
  localArrays?: Map<string, Float64Array> | undefined;
  readVar?: ((name: string) => CSimValue | undefined) | undefined;
  writeVar?: ((name: string, val: CSimValue) => void) | undefined;
  setField?: ((objName: string, fieldName: string, val: CSimValue) => void) | undefined;
  invokeCallback?: ((fnName: string, args: CSimValue[]) => CSimValue | undefined) | undefined;
  rawArgNames?: (string | undefined)[] | undefined;
}

const ENOENT = 2;
const EDOM = 33;
const ERANGE = 34;
const EBADF = 9;
const EINVAL = 22;

export const SUPPORTED_SIM_STDLIB_FUNCTIONS: ReadonlySet<string> = new Set<string>([
  // <math.h>
  "sin",
  "sinf",
  "cos",
  "cosf",
  "tan",
  "tanf",
  "asin",
  "asinf",
  "acos",
  "acosf",
  "atan",
  "atanf",
  "atan2",
  "atan2f",
  "sinh",
  "sinhf",
  "cosh",
  "coshf",
  "tanh",
  "tanhf",
  "asinh",
  "acosh",
  "atanh",
  "exp",
  "expf",
  "exp2",
  "exp2f",
  "expm1",
  "log",
  "logf",
  "log10",
  "log10f",
  "log2",
  "log2f",
  "log1p",
  "pow",
  "powf",
  "sqrt",
  "sqrtf",
  "cbrt",
  "cbrtf",
  "hypot",
  "hypotf",
  "fabs",
  "fabsf",
  "fmod",
  "fmodf",
  "remainder",
  "fma",
  "fmaf",
  "fmin",
  "fminf",
  "fmax",
  "fmaxf",
  "fdim",
  "floor",
  "floorf",
  "ceil",
  "ceilf",
  "trunc",
  "truncf",
  "round",
  "roundf",
  "lround",
  "rint",
  "copysign",
  "ldexp",
  "frexp",
  "isnan",
  "isinf",
  "isfinite",
  "signbit",
  // <stdlib.h>
  "abs",
  "labs",
  "llabs",
  "atoi",
  "atol",
  "atoll",
  "atof",
  "strtol",
  "strtoul",
  "strtoll",
  "strtoull",
  "strtod",
  "strtof",
  "rand",
  "srand",
  "malloc",
  "calloc",
  "realloc",
  "free",
  "exit",
  "_Exit",
  "abort",
  "getenv",
  "qsort",
  "bsearch",
  // <inttypes.h>
  "imaxabs",
  "strtoimax",
  "strtoumax",
  // <string.h> & <strings.h>
  "strlen",
  "strnlen",
  "strcmp",
  "strncmp",
  "strcasecmp",
  "strncasecmp",
  "strcpy",
  "strncpy",
  "strcat",
  "strncat",
  "strchr",
  "strrchr",
  "strstr",
  "strspn",
  "strcspn",
  "strpbrk",
  "strtok",
  "strerror",
  "memcpy",
  "memmove",
  "memset",
  "memcmp",
  "memchr",
  "bzero",
  "bcopy",
  "bcmp",
  "ffs",
  // <ctype.h>
  "isalnum",
  "isalpha",
  "isblank",
  "iscntrl",
  "isdigit",
  "isgraph",
  "islower",
  "isprint",
  "ispunct",
  "isspace",
  "isupper",
  "isxdigit",
  "tolower",
  "toupper",
  // <stdio.h>
  "printf",
  "fprintf",
  "sprintf",
  "snprintf",
  "scanf",
  "fscanf",
  "sscanf",
  "puts",
  "fputs",
  "putchar",
  "getchar",
  "fputc",
  "fgetc",
  "fgets",
  "fopen",
  "fclose",
  "fread",
  "fwrite",
  "fflush",
  "fseek",
  "ftell",
  "rewind",
  "feof",
  "ferror",
  "clearerr",
  "perror",
  "remove",
  "rename",
  // <time.h>, <sys/time.h>, <sys/stat.h>, <unistd.h>, <fcntl.h>
  "time",
  "clock",
  "difftime",
  "mktime",
  "gmtime",
  "localtime",
  "strftime",
  "clock_gettime",
  "nanosleep",
  "gettimeofday",
  "stat",
  "fstat",
  "mkdir",
  "chmod",
  "sleep",
  "usleep",
  "getpid",
  "getppid",
  "isatty",
  "access",
  "unlink",
  "getcwd",
  "chdir",
  "open",
  "creat",
  "close",
  "read",
  "write",
  "lseek",
  // <fenv.h>
  "fegetround",
  "fesetround",
  "feclearexcept",
  "fetestexcept",
  "feraiseexcept",
  // <netinet/in.h>
  "htons",
  "htonl",
  "ntohs",
  "ntohl",
  // <semaphore.h>
  "sem_init",
  "sem_destroy",
  "sem_wait",
  "sem_trywait",
  "sem_post",
  "sem_getvalue",
  // <threads.h>
  "mtx_init",
  "mtx_lock",
  "mtx_trylock",
  "mtx_unlock",
  "mtx_destroy",
  "thrd_current",
  "thrd_yield",
  "thrd_exit",
  // <assert.h>
  "assert",
  "__ms_assert_fail",
  // <signal.h>
  "signal",
  "raise",
  // <pthread.h> & <stdatomic.h>
  "pthread_create",
  "pthread_join",
  "pthread_detach",
  "pthread_self",
  "pthread_exit",
  "pthread_mutex_init",
  "pthread_mutex_destroy",
  "pthread_mutex_lock",
  "pthread_mutex_trylock",
  "pthread_mutex_unlock",
  "pthread_cond_init",
  "pthread_cond_destroy",
  "pthread_cond_wait",
  "pthread_cond_signal",
  "pthread_cond_broadcast",
  "atomic_load",
  "atomic_store",
  "atomic_exchange",
  "atomic_fetch_add",
  "atomic_fetch_sub",
  "atomic_fetch_or",
  "atomic_fetch_and",
  "atomic_fetch_xor",
  "atomic_thread_fence",
]);

function toCharCode(val: CSimValue | undefined): number {
  if (typeof val === "string") return val.length > 0 ? val.charCodeAt(0) : 0;
  return Math.trunc(Number(val ?? 0)) & 0xff;
}

function asStr(val: CSimValue | undefined): string {
  if (typeof val === "string") return val;
  if (val === undefined || val === false) return "";
  return String(val);
}

/**
 * Formats a C printf-style format string against runtime argument values.
 */
export function formatCPrintf(fmt: string, args: CSimValue[]): string {
  let out = "";
  let argIdx = 0;
  let i = 0;

  while (i < fmt.length) {
    const ch = fmt[i]!;
    if (ch !== "%") {
      out += ch;
      i++;
      continue;
    }
    if (i + 1 < fmt.length && fmt[i + 1] === "%") {
      out += "%";
      i += 2;
      continue;
    }

    let j = i + 1;
    let leftAlign = false;
    let plusSign = false;
    let spaceSign = false;
    let zeroPad = false;
    while (j < fmt.length && "-+ #0".includes(fmt[j]!)) {
      if (fmt[j] === "-") leftAlign = true;
      else if (fmt[j] === "+") plusSign = true;
      else if (fmt[j] === " ") spaceSign = true;
      else if (fmt[j] === "0") zeroPad = true;
      j++;
    }

    let width = 0;
    if (j < fmt.length && fmt[j] === "*") {
      width = Math.max(0, Math.trunc(Number(args[argIdx++] ?? 0)));
      j++;
    } else {
      while (j < fmt.length && fmt[j]! >= "0" && fmt[j]! <= "9") {
        width = width * 10 + Number(fmt[j]);
        j++;
      }
    }

    let precision: number | null = null;
    if (j < fmt.length && fmt[j] === ".") {
      j++;
      if (j < fmt.length && fmt[j] === "*") {
        precision = Math.max(0, Math.trunc(Number(args[argIdx++] ?? 0)));
        j++;
      } else {
        precision = 0;
        while (j < fmt.length && fmt[j]! >= "0" && fmt[j]! <= "9") {
          precision = precision * 10 + Number(fmt[j]);
          j++;
        }
      }
    }

    while (j < fmt.length && "hlLzjt".includes(fmt[j]!)) {
      j++;
    }

    if (j >= fmt.length) {
      out += fmt.slice(i);
      break;
    }

    const spec = fmt[j]!;
    const raw = args[argIdx++];
    let formatted = "";

    switch (spec) {
      case "d":
      case "i": {
        const n = Math.trunc(Number(raw ?? 0));
        const sign = n < 0 ? "-" : plusSign ? "+" : spaceSign ? " " : "";
        const digits = String(Math.abs(n));
        formatted = sign + digits;
        break;
      }
      case "u": {
        const n = Math.trunc(Number(raw ?? 0)) >>> 0;
        formatted = String(n);
        break;
      }
      case "x":
      case "X": {
        const n = Math.trunc(Number(raw ?? 0)) >>> 0;
        const hex = n.toString(16);
        formatted = spec === "X" ? hex.toUpperCase() : hex;
        break;
      }
      case "o": {
        const n = Math.trunc(Number(raw ?? 0)) >>> 0;
        formatted = n.toString(8);
        break;
      }
      case "f":
      case "F": {
        const n = Number(raw ?? 0);
        const p = precision ?? 6;
        const sign = n < 0 ? "-" : plusSign ? "+" : spaceSign ? " " : "";
        formatted = Number.isFinite(n) ? sign + Math.abs(n).toFixed(p) : String(n);
        break;
      }
      case "e":
      case "E": {
        const n = Number(raw ?? 0);
        const p = precision ?? 6;
        const s = Number.isFinite(n) ? n.toExponential(p) : String(n);
        formatted = spec === "E" ? s.toUpperCase() : s;
        break;
      }
      case "g":
      case "G": {
        const n = Number(raw ?? 0);
        const p = Math.max(1, precision ?? 6);
        const s = Number.isFinite(n) ? Number(n.toPrecision(p)).toString() : String(n);
        formatted = spec === "G" ? s.toUpperCase() : s;
        break;
      }
      case "c": {
        const code = typeof raw === "string" ? raw.charCodeAt(0) || 0 : Math.trunc(Number(raw ?? 0)) & 0xff;
        formatted = String.fromCharCode(code);
        break;
      }
      case "s": {
        const s = asStr(raw);
        formatted = precision !== null ? s.slice(0, precision) : s;
        break;
      }
      case "p": {
        const n = Math.trunc(Number(raw ?? 0)) >>> 0;
        formatted = n === 0 ? "(nil)" : `0x${n.toString(16)}`;
        break;
      }
      default: {
        formatted = `%${spec}`;
        break;
      }
    }

    if (width > formatted.length) {
      const padChar = zeroPad && !leftAlign && "diuxXofFeEgG".includes(spec) ? "0" : " ";
      const pad = padChar.repeat(width - formatted.length);
      if (leftAlign) {
        formatted = formatted + pad;
      } else if (
        padChar === "0" &&
        (formatted.startsWith("-") || formatted.startsWith("+") || formatted.startsWith(" "))
      ) {
        formatted = formatted[0]! + pad + formatted.slice(1);
      } else {
        formatted = pad + formatted;
      }
    }

    out += formatted;
    i = j + 1;
  }

  return out;
}

export interface CStdlibRuntimeOptions {
  stdin?: string | undefined;
  files?: Record<string, string> | undefined;
}

export class CStdlibRuntime {
  errno = 0;
  private rngState = 1;
  readonly stdout: string[] = [];
  readonly stderr: string[] = [];
  readonly assertions: string[] = [];
  exited = false;
  exitCode = 0;
  readonly heap = new Map<number, CSimHeapBlock>();
  private nextHeapPtr = 0x1000;
  readonly mutexes = new Map<number, boolean>();
  readonly fds = new Map<number, CSimFdState>();
  readonly virtualFiles = new Map<string, string>();
  readonly virtualFileModes = new Map<string, number>();
  readonly openStreams = new Map<number, CSimFileStream>();
  private nextStreamId = 0x2000;
  private nextFd = 3;
  private nextThreadId = 1;
  private readonly signals = new Map<number, number>();
  private strtokStr = "";
  private strtokPos = 0;
  private stdinBuffer = "";
  private stdinPos = 0;
  private lastTmTimeSec = 0;
  private cwd = "/";
  private fpRoundMode = 0; // FE_TONEAREST
  private fpExceptFlags = 0;
  readonly semaphores = new Map<string, number>();

  constructor(options?: CStdlibRuntimeOptions) {
    if (options?.stdin !== undefined) {
      this.stdinBuffer = options.stdin;
    }
    if (options?.files) {
      for (const [filePath, content] of Object.entries(options.files)) {
        this.virtualFiles.set(filePath, content);
      }
    }
  }

  private writeToStream(handle: number, text: string): boolean {
    if (handle === 1) {
      this.stdout.push(text);
      return true;
    }
    if (handle === 2) {
      this.stderr.push(text);
      return true;
    }
    const stream = this.openStreams.get(handle);
    if (!stream) {
      this.errno = EBADF;
      return false;
    }
    const existing = this.virtualFiles.get(stream.path) ?? "";
    const updated = existing.slice(0, stream.pos) + text + existing.slice(stream.pos + text.length);
    this.virtualFiles.set(stream.path, updated);
    stream.pos += text.length;
    return true;
  }

  /** Reads up to `maxBytes` UTF-8 bytes from the seeded stdin buffer (used by WASI `fd_read`). */
  readStdinBytes(maxBytes: number): Uint8Array {
    if (this.stdinPos >= this.stdinBuffer.length || maxBytes <= 0) return new Uint8Array(0);
    const slice = this.stdinBuffer.slice(this.stdinPos, this.stdinPos + maxBytes);
    this.stdinPos += slice.length;
    return new TextEncoder().encode(slice);
  }

  /** Returns the next deterministic PRNG byte from the runtime's seeded generator (used by WASI `random_get`). */
  nextRandomByte(): number {
    this.rngState = (Math.imul(1103515245, this.rngState) + 12345) >>> 0;
    return (this.rngState >>> 16) & 0xff;
  }

  private allocHeap(byteLength: number, zeroFill: boolean): number {
    const clampedBytes = Math.max(0, Math.min(16 * 1024 * 1024, Math.trunc(byteLength)));
    const elemCount = Math.max(1, Math.ceil(clampedBytes / 8), clampedBytes > 0 && clampedBytes < 8 ? clampedBytes : 1);
    const elements = new Float64Array(elemCount);
    if (!zeroFill) {
      elements.fill(0);
    }
    const ptr = this.nextHeapPtr;
    this.nextHeapPtr += Math.max(64, elemCount * 8);
    this.heap.set(ptr, { elements, byteLength: clampedBytes });
    return ptr;
  }

  private resolveBuffer(
    ptrOrName: CSimValue | undefined,
    rawName: string | undefined,
    simCtx: CSimRuntimeContext,
  ): Float64Array | undefined {
    if (typeof ptrOrName === "number" && this.heap.has(ptrOrName)) {
      return this.heap.get(ptrOrName)!.elements;
    }
    if (rawName && simCtx.localArrays?.has(rawName)) {
      return simCtx.localArrays.get(rawName);
    }
    return undefined;
  }

  call(name: string, args: CSimValue[], simCtx: CSimRuntimeContext): CSimValue | undefined {
    const n0 = Number(args[0] ?? 0);
    const n1 = Number(args[1] ?? 0);
    const n2 = Number(args[2] ?? 0);
    const n3 = Number(args[3] ?? 0);

    switch (name) {
      // ── <math.h> ──────────────────────────────────────────────────────────
      case "sin":
        return Math.sin(n0);
      case "sinf":
        return Math.fround(Math.sin(n0));
      case "cos":
        return Math.cos(n0);
      case "cosf":
        return Math.fround(Math.cos(n0));
      case "tan":
        return Math.tan(n0);
      case "tanf":
        return Math.fround(Math.tan(n0));
      case "asin":
      case "asinf": {
        if (n0 < -1 || n0 > 1) this.errno = EDOM;
        const r = Math.asin(n0);
        return name === "asinf" ? Math.fround(r) : r;
      }
      case "acos":
      case "acosf": {
        if (n0 < -1 || n0 > 1) this.errno = EDOM;
        const r = Math.acos(n0);
        return name === "acosf" ? Math.fround(r) : r;
      }
      case "atan":
        return Math.atan(n0);
      case "atanf":
        return Math.fround(Math.atan(n0));
      case "atan2":
        return Math.atan2(n0, n1);
      case "atan2f":
        return Math.fround(Math.atan2(n0, n1));
      case "sinh":
        return Math.sinh(n0);
      case "sinhf":
        return Math.fround(Math.sinh(n0));
      case "cosh":
        return Math.cosh(n0);
      case "coshf":
        return Math.fround(Math.cosh(n0));
      case "tanh":
        return Math.tanh(n0);
      case "tanhf":
        return Math.fround(Math.tanh(n0));
      case "asinh":
        return Math.asinh(n0);
      case "acosh":
        if (n0 < 1) this.errno = EDOM;
        return Math.acosh(n0);
      case "atanh":
        if (n0 <= -1 || n0 >= 1) this.errno = EDOM;
        return Math.atanh(n0);
      case "exp":
        return Math.exp(n0);
      case "expf":
        return Math.fround(Math.exp(n0));
      case "exp2":
        return 2 ** n0;
      case "exp2f":
        return Math.fround(2 ** n0);
      case "expm1":
        return Math.expm1(n0);
      case "log":
      case "logf": {
        if (n0 < 0) this.errno = EDOM;
        else if (n0 === 0) this.errno = ERANGE;
        const r = Math.log(n0);
        return name === "logf" ? Math.fround(r) : r;
      }
      case "log10":
      case "log10f": {
        if (n0 < 0) this.errno = EDOM;
        else if (n0 === 0) this.errno = ERANGE;
        const r = Math.log10(n0);
        return name === "log10f" ? Math.fround(r) : r;
      }
      case "log2":
      case "log2f": {
        if (n0 < 0) this.errno = EDOM;
        else if (n0 === 0) this.errno = ERANGE;
        const r = Math.log2(n0);
        return name === "log2f" ? Math.fround(r) : r;
      }
      case "log1p":
        if (n0 <= -1) this.errno = n0 < -1 ? EDOM : ERANGE;
        return Math.log1p(n0);
      case "pow":
        return Math.pow(n0, n1);
      case "powf":
        return Math.fround(Math.pow(n0, n1));
      case "sqrt":
      case "sqrtf": {
        if (n0 < 0) {
          this.errno = EDOM;
          return Number.NaN;
        }
        const r = Math.sqrt(n0);
        return name === "sqrtf" ? Math.fround(r) : r;
      }
      case "cbrt":
        return Math.cbrt(n0);
      case "cbrtf":
        return Math.fround(Math.cbrt(n0));
      case "hypot":
        return Math.hypot(n0, n1);
      case "hypotf":
        return Math.fround(Math.hypot(n0, n1));
      case "fabs":
        return Math.abs(n0);
      case "fabsf":
        return Math.fround(Math.abs(n0));
      case "fmod":
        return n1 === 0 ? ((this.errno = EDOM), Number.NaN) : n0 % n1;
      case "fmodf":
        return n1 === 0 ? ((this.errno = EDOM), Number.NaN) : Math.fround(n0 % n1);
      case "remainder":
        return n1 === 0 ? ((this.errno = EDOM), Number.NaN) : n0 - Math.round(n0 / n1) * n1;
      case "fma":
        return n0 * n1 + n2;
      case "fmaf":
        return Math.fround(n0 * n1 + n2);
      case "fmin":
        return Math.min(n0, n1);
      case "fminf":
        return Math.fround(Math.min(n0, n1));
      case "fmax":
        return Math.max(n0, n1);
      case "fmaxf":
        return Math.fround(Math.max(n0, n1));
      case "fdim":
        return n0 > n1 ? n0 - n1 : 0;
      case "floor":
        return Math.floor(n0);
      case "floorf":
        return Math.fround(Math.floor(n0));
      case "ceil":
        return Math.ceil(n0);
      case "ceilf":
        return Math.fround(Math.ceil(n0));
      case "trunc":
        return Math.trunc(n0);
      case "truncf":
        return Math.fround(Math.trunc(n0));
      case "round":
        return n0 >= 0 ? Math.floor(n0 + 0.5) : Math.ceil(n0 - 0.5);
      case "roundf":
        return Math.fround(n0 >= 0 ? Math.floor(n0 + 0.5) : Math.ceil(n0 - 0.5));
      case "lround":
      case "rint":
        return Math.round(n0);
      case "copysign":
        return Math.abs(n0) * (n1 < 0 || Object.is(n1, -0) ? -1 : 1);
      case "ldexp":
        return n0 * 2 ** Math.trunc(n1);
      case "frexp": {
        if (n0 === 0 || !Number.isFinite(n0)) return n0;
        const exp = Math.floor(Math.log2(Math.abs(n0))) + 1;
        return n0 / 2 ** exp;
      }
      case "isnan":
        return Number.isNaN(n0) ? 1 : 0;
      case "isinf":
        return Number.isNaN(n0) || Number.isFinite(n0) ? 0 : 1;
      case "isfinite":
        return Number.isFinite(n0) ? 1 : 0;
      case "signbit":
        return n0 < 0 || Object.is(n0, -0) ? 1 : 0;

      // ── <stdlib.h> & <inttypes.h> ─────────────────────────────────────────
      case "abs":
      case "labs":
      case "llabs":
      case "imaxabs":
        return Math.abs(Math.trunc(n0));
      case "atoi":
      case "atol":
      case "atoll": {
        const parsed = Number.parseInt(asStr(args[0]).trim(), 10);
        return Number.isNaN(parsed) ? 0 : parsed;
      }
      case "atof": {
        const parsed = Number.parseFloat(asStr(args[0]).trim());
        return Number.isNaN(parsed) ? 0 : parsed;
      }
      case "strtol":
      case "strtoll":
      case "strtoimax": {
        const base = Math.trunc(Number(args[2] ?? 10));
        const parsed = Number.parseInt(asStr(args[0]).trim(), base === 0 ? undefined : base);
        return Number.isNaN(parsed) ? 0 : parsed;
      }
      case "strtoul":
      case "strtoull":
      case "strtoumax": {
        const base = Math.trunc(Number(args[2] ?? 10));
        const parsed = Number.parseInt(asStr(args[0]).trim(), base === 0 ? undefined : base);
        return Number.isNaN(parsed) ? 0 : parsed >>> 0;
      }
      case "strtod":
      case "strtof": {
        const parsed = Number.parseFloat(asStr(args[0]).trim());
        if (Number.isNaN(parsed)) return 0;
        return name === "strtof" ? Math.fround(parsed) : parsed;
      }
      case "srand": {
        this.rngState = Math.trunc(n0) >>> 0 || 1;
        return 0;
      }
      case "rand": {
        // POSIX/C deterministic 31-bit LCG
        this.rngState = (Math.imul(1103515245, this.rngState) + 12345) >>> 0;
        return (this.rngState >>> 1) & 0x7fffffff;
      }
      case "malloc":
        return this.allocHeap(n0, false);
      case "calloc":
        return this.allocHeap(n0 * n1, true);
      case "realloc": {
        const oldBlock = this.heap.get(n0);
        const newPtr = this.allocHeap(n1, true);
        if (oldBlock) {
          const newBlock = this.heap.get(newPtr)!;
          newBlock.elements.set(oldBlock.elements.subarray(0, newBlock.elements.length));
          this.heap.delete(n0);
        }
        return newPtr;
      }
      case "free":
        this.heap.delete(n0);
        return 0;
      case "exit":
      case "_Exit":
        this.exited = true;
        this.exitCode = Math.trunc(n0);
        return 0;
      case "abort":
        this.exited = true;
        this.exitCode = 134;
        return 0;
      case "getenv":
        return "";
      case "qsort": {
        const buf = this.resolveBuffer(args[0], simCtx.rawArgNames?.[0], simCtx);
        const count = Math.max(0, Math.trunc(n1));
        const cmpName = simCtx.rawArgNames?.[3];
        if (buf && count > 1) {
          const slice = Array.from(buf.subarray(0, Math.min(count, buf.length)));
          slice.sort((a, b) => {
            if (cmpName && simCtx.invokeCallback) {
              const res = simCtx.invokeCallback(cmpName, [a, b]);
              if (res !== undefined) return Number(res);
            }
            return a - b;
          });
          for (let k = 0; k < slice.length; k++) {
            buf[k] = slice[k]!;
          }
        }
        return 0;
      }
      case "bsearch": {
        const key = n0;
        const buf = this.resolveBuffer(args[1], simCtx.rawArgNames?.[1], simCtx);
        const count = Math.max(0, Math.trunc(n2));
        const cmpName = simCtx.rawArgNames?.[4];
        if (buf && count > 0) {
          let lo = 0;
          let hi = Math.min(count, buf.length) - 1;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const elem = buf[mid]!;
            const cmp =
              cmpName && simCtx.invokeCallback ? Number(simCtx.invokeCallback(cmpName, [key, elem]) ?? 0) : key - elem;
            if (cmp === 0) return elem;
            if (cmp < 0) hi = mid - 1;
            else lo = mid + 1;
          }
        }
        return 0;
      }

      // ── <string.h> & <strings.h> ──────────────────────────────────────────
      case "strlen":
        return asStr(args[0]).length;
      case "strnlen":
        return Math.min(asStr(args[0]).length, Math.max(0, Math.trunc(n1)));
      case "strcmp": {
        const s1 = asStr(args[0]);
        const s2 = asStr(args[1]);
        return s1 === s2 ? 0 : s1 < s2 ? -1 : 1;
      }
      case "strncmp": {
        const count = Math.max(0, Math.trunc(n2));
        const s1 = asStr(args[0]).slice(0, count);
        const s2 = asStr(args[1]).slice(0, count);
        return s1 === s2 ? 0 : s1 < s2 ? -1 : 1;
      }
      case "strcasecmp": {
        const s1 = asStr(args[0]).toLowerCase();
        const s2 = asStr(args[1]).toLowerCase();
        return s1 === s2 ? 0 : s1 < s2 ? -1 : 1;
      }
      case "strncasecmp": {
        const count = Math.max(0, Math.trunc(n2));
        const s1 = asStr(args[0]).slice(0, count).toLowerCase();
        const s2 = asStr(args[1]).slice(0, count).toLowerCase();
        return s1 === s2 ? 0 : s1 < s2 ? -1 : 1;
      }
      case "strcpy": {
        const destVar = simCtx.rawArgNames?.[0];
        const src = asStr(args[1]);
        if (destVar && simCtx.writeVar) simCtx.writeVar(destVar, src);
        return src;
      }
      case "strncpy": {
        const destVar = simCtx.rawArgNames?.[0];
        const count = Math.max(0, Math.trunc(n2));
        const src = asStr(args[1]).slice(0, count);
        if (destVar && simCtx.writeVar) simCtx.writeVar(destVar, src);
        return src;
      }
      case "strcat": {
        const destVar = simCtx.rawArgNames?.[0];
        const joined = asStr(args[0]) + asStr(args[1]);
        if (destVar && simCtx.writeVar) simCtx.writeVar(destVar, joined);
        return joined;
      }
      case "strncat": {
        const destVar = simCtx.rawArgNames?.[0];
        const count = Math.max(0, Math.trunc(n2));
        const joined = asStr(args[0]) + asStr(args[1]).slice(0, count);
        if (destVar && simCtx.writeVar) simCtx.writeVar(destVar, joined);
        return joined;
      }
      case "strchr": {
        const s = asStr(args[0]);
        const target = String.fromCharCode(Math.trunc(n1) & 0xff);
        const idx = s.indexOf(target);
        return idx === -1 ? 0 : s.slice(idx);
      }
      case "strrchr": {
        const s = asStr(args[0]);
        const target = String.fromCharCode(Math.trunc(n1) & 0xff);
        const idx = s.lastIndexOf(target);
        return idx === -1 ? 0 : s.slice(idx);
      }
      case "strstr": {
        const s = asStr(args[0]);
        const needle = asStr(args[1]);
        const idx = s.indexOf(needle);
        return idx === -1 ? 0 : s.slice(idx);
      }
      case "strspn": {
        const s = asStr(args[0]);
        const accept = new Set(asStr(args[1]).split(""));
        let count = 0;
        while (count < s.length && accept.has(s[count]!)) count++;
        return count;
      }
      case "strcspn": {
        const s = asStr(args[0]);
        const reject = new Set(asStr(args[1]).split(""));
        let count = 0;
        while (count < s.length && !reject.has(s[count]!)) count++;
        return count;
      }
      case "strpbrk": {
        const s = asStr(args[0]);
        const accept = new Set(asStr(args[1]).split(""));
        for (let k = 0; k < s.length; k++) {
          if (accept.has(s[k]!)) return s.slice(k);
        }
        return 0;
      }
      case "strtok": {
        if (typeof args[0] === "string") {
          this.strtokStr = args[0];
          this.strtokPos = 0;
        }
        const delims = new Set(asStr(args[1]).split(""));
        while (this.strtokPos < this.strtokStr.length && delims.has(this.strtokStr[this.strtokPos]!)) {
          this.strtokPos++;
        }
        if (this.strtokPos >= this.strtokStr.length) return 0;
        const start = this.strtokPos;
        while (this.strtokPos < this.strtokStr.length && !delims.has(this.strtokStr[this.strtokPos]!)) {
          this.strtokPos++;
        }
        return this.strtokStr.slice(start, this.strtokPos);
      }
      case "strerror": {
        const code = Math.trunc(n0);
        if (code === 0) return "Success";
        if (code === ENOENT) return "No such file or directory";
        if (code === EBADF) return "Bad file descriptor";
        if (code === EINVAL) return "Invalid argument";
        if (code === EDOM) return "Numerical argument out of domain";
        if (code === ERANGE) return "Numerical result out of range";
        return `Error ${code}`;
      }
      case "memset": {
        const buf = this.resolveBuffer(args[0], simCtx.rawArgNames?.[0], simCtx);
        if (buf) {
          const fillVal = Math.trunc(n1) & 0xff;
          const count = Math.min(buf.length, Math.max(0, Math.ceil(n2 / 8) || buf.length));
          buf.fill(fillVal, 0, count);
        }
        return args[0] ?? 0;
      }
      case "bzero": {
        const buf = this.resolveBuffer(args[0], simCtx.rawArgNames?.[0], simCtx);
        if (buf) {
          const count = Math.min(buf.length, Math.max(0, Math.ceil(n1 / 8) || buf.length));
          buf.fill(0, 0, count);
        }
        return 0;
      }
      case "memcpy":
      case "memmove": {
        const dst = this.resolveBuffer(args[0], simCtx.rawArgNames?.[0], simCtx);
        const src = this.resolveBuffer(args[1], simCtx.rawArgNames?.[1], simCtx);
        if (dst && src) {
          const count = Math.min(dst.length, src.length, Math.max(1, Math.ceil(n2 / 8)));
          for (let k = 0; k < count; k++) {
            dst[k] = src[k]!;
          }
        }
        return args[0] ?? 0;
      }
      case "bcopy": {
        const src = this.resolveBuffer(args[0], simCtx.rawArgNames?.[0], simCtx);
        const dst = this.resolveBuffer(args[1], simCtx.rawArgNames?.[1], simCtx);
        if (dst && src) {
          const count = Math.min(dst.length, src.length, Math.max(1, Math.ceil(n2 / 8)));
          for (let k = 0; k < count; k++) {
            dst[k] = src[k]!;
          }
        }
        return 0;
      }
      case "memcmp":
      case "bcmp": {
        const a = this.resolveBuffer(args[0], simCtx.rawArgNames?.[0], simCtx);
        const b = this.resolveBuffer(args[1], simCtx.rawArgNames?.[1], simCtx);
        if (a && b) {
          const count = Math.min(a.length, b.length, Math.max(1, Math.ceil(n2 / 8)));
          for (let k = 0; k < count; k++) {
            if (a[k]! !== b[k]!) return a[k]! < b[k]! ? -1 : 1;
          }
          return 0;
        }
        const sa = asStr(args[0]);
        const sb = asStr(args[1]);
        const count = Math.max(0, Math.trunc(n2));
        const pa = sa.slice(0, count);
        const pb = sb.slice(0, count);
        return pa === pb ? 0 : pa < pb ? -1 : 1;
      }
      case "memchr":
        return 0;
      case "ffs": {
        let v = Math.trunc(n0) | 0;
        if (v === 0) return 0;
        let bit = 1;
        while ((v & 1) === 0) {
          v >>>= 1;
          bit++;
        }
        return bit;
      }

      // ── <ctype.h> ─────────────────────────────────────────────────────────
      case "isdigit": {
        const c = toCharCode(args[0]);
        return c >= 48 && c <= 57 ? 1 : 0;
      }
      case "isalpha": {
        const c = toCharCode(args[0]);
        return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ? 1 : 0;
      }
      case "isalnum": {
        const c = toCharCode(args[0]);
        return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ? 1 : 0;
      }
      case "isblank": {
        const c = toCharCode(args[0]);
        return c === 32 || c === 9 ? 1 : 0;
      }
      case "iscntrl": {
        const c = toCharCode(args[0]);
        return (c >= 0 && c < 32) || c === 127 ? 1 : 0;
      }
      case "isgraph": {
        const c = toCharCode(args[0]);
        return c > 32 && c < 127 ? 1 : 0;
      }
      case "islower": {
        const c = toCharCode(args[0]);
        return c >= 97 && c <= 122 ? 1 : 0;
      }
      case "isupper": {
        const c = toCharCode(args[0]);
        return c >= 65 && c <= 90 ? 1 : 0;
      }
      case "isprint": {
        const c = toCharCode(args[0]);
        return c >= 32 && c < 127 ? 1 : 0;
      }
      case "ispunct": {
        const c = toCharCode(args[0]);
        const isAlnum = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
        return c > 32 && c < 127 && !isAlnum ? 1 : 0;
      }
      case "isspace": {
        const c = toCharCode(args[0]);
        return c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12 ? 1 : 0;
      }
      case "isxdigit": {
        const c = toCharCode(args[0]);
        return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102) ? 1 : 0;
      }
      case "tolower": {
        const c = toCharCode(args[0]);
        return c >= 65 && c <= 90 ? c + 32 : c;
      }
      case "toupper": {
        const c = toCharCode(args[0]);
        return c >= 97 && c <= 122 ? c - 32 : c;
      }

      // ── <stdio.h> ─────────────────────────────────────────────────────────
      case "printf": {
        const text = formatCPrintf(asStr(args[0]), args.slice(1));
        this.stdout.push(text);
        return text.length;
      }
      case "fprintf": {
        const stream = Math.trunc(n0);
        const text = formatCPrintf(asStr(args[1]), args.slice(2));
        return this.writeToStream(stream, text) ? text.length : -1;
      }
      case "sprintf": {
        const destVar = simCtx.rawArgNames?.[0];
        const text = formatCPrintf(asStr(args[1]), args.slice(2));
        if (destVar && simCtx.writeVar) simCtx.writeVar(destVar, text);
        return text.length;
      }
      case "snprintf": {
        const destVar = simCtx.rawArgNames?.[0];
        const maxSize = Math.max(0, Math.trunc(n1));
        const full = formatCPrintf(asStr(args[2]), args.slice(3));
        const written = maxSize > 0 ? full.slice(0, maxSize - 1) : "";
        if (destVar && simCtx.writeVar) simCtx.writeVar(destVar, written);
        return full.length;
      }
      case "puts": {
        const text = asStr(args[0]);
        this.stdout.push(`${text}\n`);
        return text.length + 1;
      }
      case "fputs": {
        const text = asStr(args[0]);
        return this.writeToStream(Math.trunc(n1), text) ? text.length : -1;
      }
      case "putchar": {
        const ch = String.fromCharCode(Math.trunc(n0) & 0xff);
        this.stdout.push(ch);
        return Math.trunc(n0) & 0xff;
      }
      case "fflush":
        return 0;
      case "scanf": {
        const rest = this.stdinBuffer.slice(this.stdinPos);
        return this.runScanf(rest, asStr(args[0]), 1, simCtx, (consumed) => {
          this.stdinPos += consumed;
        });
      }
      case "sscanf":
        return this.runScanf(asStr(args[0]), asStr(args[1]), 2, simCtx);
      case "fscanf": {
        const stream = this.openStreams.get(Math.trunc(n0));
        if (!stream) {
          this.errno = EBADF;
          return -1;
        }
        const content = this.virtualFiles.get(stream.path) ?? "";
        const rest = content.slice(stream.pos);
        return this.runScanf(rest, asStr(args[1]), 2, simCtx, (consumed) => {
          stream.pos += consumed;
          if (stream.pos >= content.length) stream.eof = true;
        });
      }
      case "fopen": {
        const filePath = asStr(args[0]);
        const mode = asStr(args[1]) || "r";
        const baseMode = mode[0] ?? "r";
        const exists = this.virtualFiles.has(filePath);
        if (baseMode === "r" && !exists) {
          this.errno = ENOENT;
          return 0;
        }
        if (baseMode === "w") {
          this.virtualFiles.set(filePath, "");
        } else if (!exists) {
          this.virtualFiles.set(filePath, "");
        }
        const handle = this.nextStreamId++;
        const pos = baseMode === "a" ? (this.virtualFiles.get(filePath)?.length ?? 0) : 0;
        this.openStreams.set(handle, { path: filePath, mode, pos, eof: false, error: false });
        return handle;
      }
      case "fclose": {
        const handle = Math.trunc(n0);
        if (!this.openStreams.has(handle)) {
          this.errno = EBADF;
          return -1;
        }
        this.openStreams.delete(handle);
        return 0;
      }
      case "fwrite": {
        const count = Math.max(0, Math.trunc(n1) * Math.trunc(n2));
        const handle = Math.trunc(n3);
        const rawText = asStr(args[0]);
        const chunk = count > 0 && count < rawText.length ? rawText.slice(0, count) : rawText;
        if (handle === 1 || handle === 2) {
          if (handle === 2) this.stderr.push(chunk);
          else this.stdout.push(chunk);
          return Math.trunc(n2);
        }
        const stream = this.openStreams.get(handle);
        if (!stream) {
          this.errno = EBADF;
          return 0;
        }
        const existing = this.virtualFiles.get(stream.path) ?? "";
        const updated = existing.slice(0, stream.pos) + chunk + existing.slice(stream.pos + chunk.length);
        this.virtualFiles.set(stream.path, updated);
        stream.pos += chunk.length;
        return Math.trunc(n2) || chunk.length;
      }
      case "fread": {
        const destVar = simCtx.rawArgNames?.[0];
        const count = Math.max(0, Math.trunc(n1) * Math.trunc(n2));
        const stream = this.openStreams.get(Math.trunc(n3));
        if (!stream) {
          this.errno = EBADF;
          return 0;
        }
        const content = this.virtualFiles.get(stream.path) ?? "";
        const avail = Math.min(count, Math.max(0, content.length - stream.pos));
        const chunk = content.slice(stream.pos, stream.pos + avail);
        stream.pos += avail;
        if (stream.pos >= content.length) stream.eof = true;
        if (destVar && simCtx.writeVar) simCtx.writeVar(destVar, chunk);
        return Math.trunc(n1) > 0 ? Math.floor(avail / Math.trunc(n1)) : avail;
      }
      case "fgets": {
        const destVar = simCtx.rawArgNames?.[0];
        const maxSize = Math.max(0, Math.trunc(n1));
        const stream = this.openStreams.get(Math.trunc(n2));
        if (!stream) {
          this.errno = EBADF;
          return 0;
        }
        const content = this.virtualFiles.get(stream.path) ?? "";
        if (stream.pos >= content.length || maxSize <= 1) {
          stream.eof = true;
          return 0;
        }
        const nlIdx = content.indexOf("\n", stream.pos);
        const endIdx =
          nlIdx !== -1
            ? Math.min(nlIdx + 1, stream.pos + maxSize - 1)
            : Math.min(content.length, stream.pos + maxSize - 1);
        const line = content.slice(stream.pos, endIdx);
        stream.pos = endIdx;
        if (stream.pos >= content.length) stream.eof = true;
        if (destVar && simCtx.writeVar) simCtx.writeVar(destVar, line);
        return line;
      }
      case "fputc": {
        const ch = String.fromCharCode(Math.trunc(n0) & 0xff);
        const handle = Math.trunc(n1);
        if (handle === 1 || handle === 2) {
          if (handle === 2) this.stderr.push(ch);
          else this.stdout.push(ch);
          return Math.trunc(n0) & 0xff;
        }
        const stream = this.openStreams.get(handle);
        if (!stream) return -1;
        const existing = this.virtualFiles.get(stream.path) ?? "";
        this.virtualFiles.set(stream.path, existing.slice(0, stream.pos) + ch + existing.slice(stream.pos + 1));
        stream.pos++;
        return Math.trunc(n0) & 0xff;
      }
      case "fgetc": {
        const stream = this.openStreams.get(Math.trunc(n0));
        if (!stream) return -1;
        const content = this.virtualFiles.get(stream.path) ?? "";
        if (stream.pos >= content.length) {
          stream.eof = true;
          return -1;
        }
        return content.charCodeAt(stream.pos++);
      }
      case "getchar": {
        if (this.stdinPos >= this.stdinBuffer.length) return -1;
        return this.stdinBuffer.charCodeAt(this.stdinPos++);
      }
      case "fseek": {
        const stream = this.openStreams.get(Math.trunc(n0));
        if (!stream) {
          this.errno = EBADF;
          return -1;
        }
        const content = this.virtualFiles.get(stream.path) ?? "";
        const whence = Math.trunc(n2);
        const nextPos =
          whence === 0 ? Math.trunc(n1) : whence === 1 ? stream.pos + Math.trunc(n1) : content.length + Math.trunc(n1);
        if (nextPos < 0) {
          this.errno = EINVAL;
          return -1;
        }
        stream.pos = nextPos;
        stream.eof = false;
        return 0;
      }
      case "ftell": {
        const stream = this.openStreams.get(Math.trunc(n0));
        if (!stream) {
          this.errno = EBADF;
          return -1;
        }
        return stream.pos;
      }
      case "rewind": {
        const stream = this.openStreams.get(Math.trunc(n0));
        if (stream) {
          stream.pos = 0;
          stream.eof = false;
          stream.error = false;
        }
        return 0;
      }
      case "feof": {
        const stream = this.openStreams.get(Math.trunc(n0));
        return stream?.eof ? 1 : 0;
      }
      case "ferror": {
        const stream = this.openStreams.get(Math.trunc(n0));
        return stream?.error ? 1 : 0;
      }
      case "clearerr": {
        const stream = this.openStreams.get(Math.trunc(n0));
        if (stream) {
          stream.eof = false;
          stream.error = false;
        }
        return 0;
      }
      case "remove": {
        const p = asStr(args[0]);
        if (!this.virtualFiles.has(p)) {
          this.errno = ENOENT;
          return -1;
        }
        this.virtualFiles.delete(p);
        return 0;
      }
      case "rename": {
        const oldP = asStr(args[0]);
        const newP = asStr(args[1]);
        const content = this.virtualFiles.get(oldP);
        if (content === undefined) {
          this.errno = ENOENT;
          return -1;
        }
        this.virtualFiles.delete(oldP);
        this.virtualFiles.set(newP, content);
        return 0;
      }
      case "perror": {
        const prefix = asStr(args[0]);
        this.stderr.push(prefix ? `${prefix}: error ${this.errno}\n` : `error ${this.errno}\n`);
        return 0;
      }

      // ── <time.h>, <sys/time.h>, <sys/stat.h>, <unistd.h>, <fcntl.h> ──────
      case "time": {
        const tSec = Math.floor(simCtx.time);
        const tlocVar = simCtx.rawArgNames?.[0];
        if (tlocVar && n0 !== 0 && simCtx.writeVar) simCtx.writeVar(tlocVar, tSec);
        return tSec;
      }
      case "clock":
        return Math.round(simCtx.time * 1_000_000);
      case "difftime":
        return n0 - n1;
      case "clock_gettime": {
        const tpVar = simCtx.rawArgNames?.[1];
        const sec = Math.floor(simCtx.time);
        const nsec = Math.round((simCtx.time - sec) * 1_000_000_000);
        if (tpVar && simCtx.setField) {
          simCtx.setField(tpVar, "tv_sec", sec);
          simCtx.setField(tpVar, "tv_nsec", nsec);
        }
        return 0;
      }
      case "gettimeofday": {
        const tvVar = simCtx.rawArgNames?.[0];
        const sec = Math.floor(simCtx.time);
        const usec = Math.round((simCtx.time - sec) * 1_000_000);
        if (tvVar && simCtx.setField) {
          simCtx.setField(tvVar, "tv_sec", sec);
          simCtx.setField(tvVar, "tv_usec", usec);
        }
        return 0;
      }
      case "gmtime":
      case "localtime": {
        this.lastTmTimeSec = Math.trunc(n0);
        return 0x3000;
      }
      case "mktime":
        return this.lastTmTimeSec;
      case "strftime": {
        const destVar = simCtx.rawArgNames?.[0];
        const maxSize = Math.max(0, Math.trunc(n1));
        const fmt = asStr(args[2]);
        const d = new Date(this.lastTmTimeSec * 1000);
        const pad2 = (v: number) => String(v).padStart(2, "0");
        const formatted = fmt
          .replace(/%Y/g, String(d.getUTCFullYear()))
          .replace(/%m/g, pad2(d.getUTCMonth() + 1))
          .replace(/%d/g, pad2(d.getUTCDate()))
          .replace(/%H/g, pad2(d.getUTCHours()))
          .replace(/%M/g, pad2(d.getUTCMinutes()))
          .replace(/%S/g, pad2(d.getUTCSeconds()));
        const written = maxSize > 0 ? formatted.slice(0, maxSize - 1) : "";
        if (destVar && simCtx.writeVar) simCtx.writeVar(destVar, written);
        return written.length;
      }
      case "stat": {
        const p = asStr(args[0]);
        const stVar = simCtx.rawArgNames?.[1];
        const content = this.virtualFiles.get(p);
        if (content === undefined) {
          this.errno = ENOENT;
          return -1;
        }
        if (stVar && simCtx.setField) {
          simCtx.setField(stVar, "st_size", content.length);
          simCtx.setField(stVar, "st_mode", this.virtualFileModes.get(p) ?? 0o644);
        }
        return 0;
      }
      case "fstat": {
        const fdEntry = this.fds.get(Math.trunc(n0));
        const stVar = simCtx.rawArgNames?.[1];
        if (!fdEntry) {
          this.errno = EBADF;
          return -1;
        }
        if (stVar && simCtx.setField) {
          simCtx.setField(stVar, "st_size", fdEntry.data.length);
          simCtx.setField(stVar, "st_mode", 0o644);
        }
        return 0;
      }
      case "mkdir": {
        const p = asStr(args[0]);
        this.virtualFileModes.set(p, Math.trunc(n1) || 0o755);
        return 0;
      }
      case "chmod": {
        const p = asStr(args[0]);
        this.virtualFileModes.set(p, Math.trunc(n1));
        return 0;
      }
      case "nanosleep":
      case "sleep":
      case "usleep":
        return 0;
      case "getpid":
        return 1;
      case "getppid":
        return 0;
      case "isatty":
        return n0 >= 0 && n0 <= 2 ? 1 : 0;
      case "access": {
        const p = asStr(args[0]);
        if (this.virtualFiles.has(p)) return 0;
        this.errno = ENOENT;
        return -1;
      }
      case "unlink": {
        const p = asStr(args[0]);
        if (!this.virtualFiles.has(p)) {
          this.errno = ENOENT;
          return -1;
        }
        this.virtualFiles.delete(p);
        return 0;
      }
      case "getcwd": {
        const destVar = simCtx.rawArgNames?.[0];
        const maxSize = Math.max(0, Math.trunc(n1));
        const val = maxSize > 0 ? this.cwd.slice(0, maxSize - 1) : this.cwd;
        if (destVar && simCtx.writeVar) simCtx.writeVar(destVar, val);
        return val;
      }
      case "chdir": {
        const nextDir = asStr(args[0]);
        if (!nextDir) {
          this.errno = ENOENT;
          return -1;
        }
        this.cwd = nextDir;
        return 0;
      }
      // ── <fenv.h> ──────────────────────────────────────────────────────────
      case "fegetround":
        return this.fpRoundMode;
      case "fesetround": {
        const mode = Math.trunc(n0);
        if (mode !== 0 && mode !== 0x0400 && mode !== 0x0800 && mode !== 0x0c00) return -1;
        this.fpRoundMode = mode;
        return 0;
      }
      case "feclearexcept":
        this.fpExceptFlags &= ~Math.trunc(n0);
        return 0;
      case "fetestexcept":
        return this.fpExceptFlags & Math.trunc(n0);
      case "feraiseexcept":
        this.fpExceptFlags |= Math.trunc(n0);
        return 0;
      // ── <netinet/in.h> ────────────────────────────────────────────────────
      case "htons":
      case "ntohs": {
        const v = Math.trunc(n0) & 0xffff;
        return ((v & 0xff) << 8) | ((v >>> 8) & 0xff);
      }
      case "htonl":
      case "ntohl": {
        const v = Math.trunc(n0) >>> 0;
        return (((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | ((v >>> 24) & 0xff)) >>> 0;
      }
      // ── <semaphore.h> ─────────────────────────────────────────────────────
      case "sem_init": {
        const key = simCtx.rawArgNames?.[0] ?? String(Math.trunc(n0));
        this.semaphores.set(key, Math.max(0, Math.trunc(n2)));
        return 0;
      }
      case "sem_destroy": {
        const key = simCtx.rawArgNames?.[0] ?? String(Math.trunc(n0));
        this.semaphores.delete(key);
        return 0;
      }
      case "sem_wait":
      case "sem_trywait": {
        const key = simCtx.rawArgNames?.[0] ?? String(Math.trunc(n0));
        const cur = this.semaphores.get(key) ?? 0;
        if (cur <= 0) {
          this.errno = 11; // EAGAIN
          return -1;
        }
        this.semaphores.set(key, cur - 1);
        return 0;
      }
      case "sem_post": {
        const key = simCtx.rawArgNames?.[0] ?? String(Math.trunc(n0));
        const cur = this.semaphores.get(key) ?? 0;
        this.semaphores.set(key, cur + 1);
        return 0;
      }
      case "sem_getvalue": {
        const key = simCtx.rawArgNames?.[0] ?? String(Math.trunc(n0));
        const valVar = simCtx.rawArgNames?.[1];
        const cur = this.semaphores.get(key) ?? 0;
        if (valVar && simCtx.writeVar) simCtx.writeVar(valVar, cur);
        return 0;
      }
      // ── <threads.h> ───────────────────────────────────────────────────────
      case "mtx_init": {
        const key = Math.trunc(n0) || 1;
        this.mutexes.set(key, false);
        return 0; // thrd_success
      }
      case "mtx_lock": {
        this.mutexes.set(Math.trunc(n0) || 1, true);
        return 0;
      }
      case "mtx_trylock": {
        const key = Math.trunc(n0) || 1;
        if (this.mutexes.get(key)) return 1; // thrd_busy
        this.mutexes.set(key, true);
        return 0;
      }
      case "mtx_unlock": {
        this.mutexes.set(Math.trunc(n0) || 1, false);
        return 0;
      }
      case "mtx_destroy": {
        this.mutexes.delete(Math.trunc(n0) || 1);
        return 0;
      }
      case "thrd_current":
        return 1;
      case "thrd_yield":
        return 0;
      case "thrd_exit":
        this.exited = true;
        this.exitCode = Math.trunc(n0);
        return 0;
      case "open":
      case "creat": {
        const fd = this.nextFd++;
        this.fds.set(fd, { data: "", pos: 0 });
        return fd;
      }
      case "close": {
        if (!this.fds.has(n0)) {
          this.errno = EBADF;
          return -1;
        }
        this.fds.delete(n0);
        return 0;
      }
      case "read": {
        const entry = this.fds.get(n0);
        if (!entry) {
          this.errno = EBADF;
          return -1;
        }
        const avail = Math.max(0, Math.min(Math.trunc(n2), entry.data.length - entry.pos));
        entry.pos += avail;
        return avail;
      }
      case "write": {
        const count = Math.max(0, Math.trunc(n2));
        if (n0 === 1 || n0 === 2) {
          const text = asStr(args[1]).slice(0, count);
          if (n0 === 2) this.stderr.push(text);
          else this.stdout.push(text);
          return text.length;
        }
        const entry = this.fds.get(n0);
        if (!entry) {
          this.errno = EBADF;
          return -1;
        }
        const chunk = asStr(args[1]).slice(0, count);
        entry.data += chunk;
        entry.pos += chunk.length;
        return chunk.length;
      }
      case "lseek": {
        const entry = this.fds.get(n0);
        if (!entry) {
          this.errno = EBADF;
          return -1;
        }
        const whence = Math.trunc(n2);
        const nextPos =
          whence === 0
            ? Math.trunc(n1)
            : whence === 1
              ? entry.pos + Math.trunc(n1)
              : entry.data.length + Math.trunc(n1);
        if (nextPos < 0) {
          this.errno = EINVAL;
          return -1;
        }
        entry.pos = nextPos;
        return nextPos;
      }

      // ── <assert.h> ────────────────────────────────────────────────────────
      case "assert": {
        const cond = Boolean(args[0]) && args[0] !== 0;
        if (!cond) {
          this.assertions.push(`Assertion failed at t=${simCtx.time}`);
        }
        return 0;
      }
      case "__ms_assert_fail": {
        const exprText = asStr(args[0]) || "condition";
        this.assertions.push(`Assertion failed (${exprText}) at t=${simCtx.time}`);
        return 0;
      }

      // ── <signal.h> ────────────────────────────────────────────────────────
      case "signal": {
        const prev = this.signals.get(Math.trunc(n0)) ?? 0;
        this.signals.set(Math.trunc(n0), Math.trunc(n1));
        return prev;
      }
      case "raise":
        return 0;

      // ── <pthread.h> & <stdatomic.h> ───────────────────────────────────────
      case "pthread_create": {
        const id = this.nextThreadId++;
        const threadVar = simCtx.rawArgNames?.[0];
        if (threadVar && simCtx.writeVar) simCtx.writeVar(threadVar, id);
        return 0;
      }
      case "pthread_join":
      case "pthread_detach":
        return 0;
      case "pthread_self":
        return 1;
      case "pthread_exit":
        this.exited = true;
        return 0;
      case "pthread_mutex_init": {
        const key = Math.trunc(n0) || 1;
        this.mutexes.set(key, false);
        return 0;
      }
      case "pthread_mutex_destroy": {
        this.mutexes.delete(Math.trunc(n0) || 1);
        return 0;
      }
      case "pthread_mutex_lock": {
        this.mutexes.set(Math.trunc(n0) || 1, true);
        return 0;
      }
      case "pthread_mutex_trylock": {
        const key = Math.trunc(n0) || 1;
        if (this.mutexes.get(key)) return 16; // EBUSY
        this.mutexes.set(key, true);
        return 0;
      }
      case "pthread_mutex_unlock": {
        this.mutexes.set(Math.trunc(n0) || 1, false);
        return 0;
      }
      case "pthread_cond_init":
      case "pthread_cond_destroy":
      case "pthread_cond_wait":
      case "pthread_cond_signal":
      case "pthread_cond_broadcast":
        return 0;
      case "atomic_load":
        return n0;
      case "atomic_store": {
        const objVar = simCtx.rawArgNames?.[0];
        if (objVar && simCtx.writeVar) simCtx.writeVar(objVar, args[1] ?? 0);
        return 0;
      }
      case "atomic_exchange": {
        const objVar = simCtx.rawArgNames?.[0];
        const prev = Number(args[0] ?? 0);
        if (objVar && simCtx.writeVar) simCtx.writeVar(objVar, args[1] ?? 0);
        return prev;
      }
      case "atomic_fetch_add": {
        const objVar = simCtx.rawArgNames?.[0];
        const prev = Number(args[0] ?? 0);
        if (objVar && simCtx.writeVar) simCtx.writeVar(objVar, prev + n1);
        return prev;
      }
      case "atomic_fetch_sub": {
        const objVar = simCtx.rawArgNames?.[0];
        const prev = Number(args[0] ?? 0);
        if (objVar && simCtx.writeVar) simCtx.writeVar(objVar, prev - n1);
        return prev;
      }
      case "atomic_fetch_or": {
        const objVar = simCtx.rawArgNames?.[0];
        const prev = Math.trunc(Number(args[0] ?? 0));
        if (objVar && simCtx.writeVar) simCtx.writeVar(objVar, prev | Math.trunc(n1));
        return prev;
      }
      case "atomic_fetch_and": {
        const objVar = simCtx.rawArgNames?.[0];
        const prev = Math.trunc(Number(args[0] ?? 0));
        if (objVar && simCtx.writeVar) simCtx.writeVar(objVar, prev & Math.trunc(n1));
        return prev;
      }
      case "atomic_fetch_xor": {
        const objVar = simCtx.rawArgNames?.[0];
        const prev = Math.trunc(Number(args[0] ?? 0));
        if (objVar && simCtx.writeVar) simCtx.writeVar(objVar, prev ^ Math.trunc(n1));
        return prev;
      }
      case "atomic_thread_fence":
        return 0;

      default:
        return undefined;
    }
  }

  private runScanf(
    input: string,
    fmt: string,
    firstVarArgIndex: number,
    simCtx: CSimRuntimeContext,
    onDone?: (consumed: number) => void,
  ): number {
    let inPos = 0;
    let matched = 0;
    let argCursor = firstVarArgIndex;
    let fi = 0;

    while (fi < fmt.length) {
      const fch = fmt[fi]!;
      if (/\s/.test(fch)) {
        while (inPos < input.length && /\s/.test(input[inPos]!)) inPos++;
        fi++;
        continue;
      }
      if (fch !== "%") {
        if (input[inPos] !== fch) break;
        inPos++;
        fi++;
        continue;
      }
      if (fmt[fi + 1] === "%") {
        if (input[inPos] !== "%") break;
        inPos++;
        fi += 2;
        continue;
      }
      let j = fi + 1;
      let suppress = false;
      if (fmt[j] === "*") {
        suppress = true;
        j++;
      }
      let widthStr = "";
      while (j < fmt.length && /[0-9]/.test(fmt[j]!)) {
        widthStr += fmt[j]!;
        j++;
      }
      const maxWidth = widthStr.length > 0 ? Math.max(1, Number.parseInt(widthStr, 10)) : Number.POSITIVE_INFINITY;
      while (j < fmt.length && /[hlLzjt]/.test(fmt[j]!)) j++;
      const conv = fmt[j];
      if (!conv) break;

      if (conv === "n") {
        if (!suppress) {
          const targetVar = simCtx.rawArgNames?.[argCursor++];
          if (targetVar && simCtx.writeVar) {
            simCtx.writeVar(targetVar, inPos);
          }
        }
        fi = j + 1;
        continue;
      }

      if (conv === "[") {
        let k = j + 1;
        let negated = false;
        if (fmt[k] === "^") {
          negated = true;
          k++;
        }
        const allowed = new Set<number>();
        if (fmt[k] === "]") {
          allowed.add(93);
          k++;
        }
        while (k < fmt.length && fmt[k] !== "]") {
          if (k + 2 < fmt.length && fmt[k + 1] === "-" && fmt[k + 2] !== "]") {
            const lo = fmt.charCodeAt(k);
            const hi = fmt.charCodeAt(k + 2);
            for (let c = Math.min(lo, hi); c <= Math.max(lo, hi); c++) allowed.add(c);
            k += 3;
          } else {
            allowed.add(fmt.charCodeAt(k));
            k++;
          }
        }
        if (fmt[k] !== "]") break;
        j = k;
        if (inPos >= input.length) {
          if (matched === 0) {
            onDone?.(inPos);
            return -1;
          }
          break;
        }
        const start = inPos;
        while (inPos < input.length && inPos - start < maxWidth) {
          const has = allowed.has(input.charCodeAt(inPos));
          if (negated ? has : !has) break;
          inPos++;
        }
        if (inPos === start) break;
        const parsedScan = input.slice(start, inPos);
        if (!suppress) {
          const targetVar = simCtx.rawArgNames?.[argCursor++];
          if (targetVar && simCtx.writeVar) {
            simCtx.writeVar(targetVar, parsedScan);
          }
          matched++;
        }
        fi = j + 1;
        continue;
      }

      if (conv !== "c") {
        while (inPos < input.length && /\s/.test(input[inPos]!)) inPos++;
      }
      if (inPos >= input.length) {
        if (matched === 0) {
          onDone?.(inPos);
          return -1; // EOF
        }
        break;
      }

      let parsedVal: CSimValue | undefined;
      if (conv === "c") {
        parsedVal = input.charCodeAt(inPos++);
      } else if (conv === "s") {
        const start = inPos;
        while (inPos < input.length && inPos - start < maxWidth && !/\s/.test(input[inPos]!)) inPos++;
        if (inPos === start) break;
        parsedVal = input.slice(start, inPos);
      } else if (conv === "d" || conv === "i" || conv === "u" || conv === "x" || conv === "X" || conv === "o") {
        const rest = Number.isFinite(maxWidth) ? input.slice(inPos, inPos + maxWidth) : input.slice(inPos);
        const rx =
          conv === "x" || conv === "X"
            ? /^(?:0[xX])?[0-9a-fA-F]+/
            : conv === "o"
              ? /^[0-7]+/
              : conv === "i"
                ? /^[+-]?(?:0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)/
                : /^[+-]?[0-9]+/;
        const m = rx.exec(rest);
        if (!m) break;
        inPos += m[0].length;
        const radix = conv === "x" || conv === "X" ? 16 : conv === "o" ? 8 : undefined;
        const num = radix !== undefined ? Number.parseInt(m[0], radix) : Number.parseInt(m[0]);
        parsedVal = conv === "u" ? num >>> 0 : num;
      } else if (conv === "f" || conv === "F" || conv === "e" || conv === "E" || conv === "g" || conv === "G") {
        const rest = Number.isFinite(maxWidth) ? input.slice(inPos, inPos + maxWidth) : input.slice(inPos);
        const m = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
        if (!m) break;
        inPos += m[0].length;
        parsedVal = Number.parseFloat(m[0]);
      } else {
        break;
      }

      if (!suppress && parsedVal !== undefined) {
        const targetVar = simCtx.rawArgNames?.[argCursor++];
        if (targetVar && simCtx.writeVar) {
          simCtx.writeVar(targetVar, parsedVal);
        }
        matched++;
      }
      fi = j + 1;
    }

    onDone?.(inPos);
    return matched;
  }
}
