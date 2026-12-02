// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WebAssembly Linear-Memory C11 VM Runner & Stdlib Host Bridge.
 *
 * Instantiates `c-vm.wasm` from embedded zero-I/O bytes, loads compiled bytecode
 * & `.rodata`/`.data` images into linear memory, bridges C11/POSIX host syscalls
 * to `CStdlibRuntime` directly against WASM linear memory, and exposes a synchronous
 * `CStepFunction` closure compatible with `compileCStep` / `simulateCRoutine`.
 */

import { CStdlibRuntime, type CSimRuntimeContext, type CSimValue } from "../stdlib/sim-runtime.js";
import { getCVmWasmBytes } from "./c-vm-binary.js";
import type { CExecutionContext, CStepFunction } from "./step-compiler.js";
import { VM_ARG_TAG, VM_MEM, VM_TRAP } from "./vm-opcodes.js";
import type { CompiledWasmCProgram, CTypeInfo } from "./wasm-c-compiler.js";

interface CVmExports {
  memory: WebAssembly.Memory;
  vm_reset: (heapBase: number, heapEnd: number, stackTop: number) => void;
  vm_reset_stack: () => void;
  vm_set_debug: (enabled: number) => void;
  vm_alloc: (size: number) => number;
  vm_free: (ptr: number) => void;
  vm_exec: (entryPc: number, frameSize: number, maxSteps: number) => number;
  vm_invoke_func: (funcIdx: number, arg0: bigint, arg1: bigint, argCount: number) => bigint;
  vm_get_return_f64: () => number;
  vm_get_return_i64: () => bigint;
  vm_get_trap_code: () => number;
  vm_get_fp: () => number;
}

let cachedVmModule: WebAssembly.Module | null = null;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function getVmModule(): WebAssembly.Module {
  if (!cachedVmModule) {
    const bytes = getCVmWasmBytes();
    cachedVmModule = new WebAssembly.Module(bytes.slice().buffer as ArrayBuffer);
  }
  return cachedVmModule;
}

function writeTypedScalar(dv: DataView, addr: number, type: CTypeInfo, val: number): void {
  if (type.kind === "ptr") {
    dv.setUint32(addr, val >>> 0, true);
    return;
  }
  if (type.kind !== "prim") return;
  switch (type.prim) {
    case "bool":
      dv.setUint8(addr, val !== 0 ? 1 : 0);
      break;
    case "i8":
      dv.setInt8(addr, Math.trunc(val));
      break;
    case "u8":
      dv.setUint8(addr, Math.trunc(val) & 0xff);
      break;
    case "i16":
      dv.setInt16(addr, Math.trunc(val), true);
      break;
    case "u16":
      dv.setUint16(addr, Math.trunc(val) & 0xffff, true);
      break;
    case "i32":
      dv.setInt32(addr, Math.trunc(val) | 0, true);
      break;
    case "u32":
      dv.setUint32(addr, Math.trunc(val) >>> 0, true);
      break;
    case "i64":
      dv.setBigInt64(addr, BigInt(Math.trunc(val)), true);
      break;
    case "u64":
      dv.setBigUint64(addr, BigInt(Math.trunc(val)), true);
      break;
    case "f32":
      dv.setFloat32(addr, Math.fround(val), true);
      break;
    case "f64":
      dv.setFloat64(addr, val, true);
      break;
  }
}

function readTypedScalar(dv: DataView, addr: number, type: CTypeInfo): number | undefined {
  if (type.kind === "ptr") return dv.getUint32(addr, true);
  if (type.kind !== "prim") return undefined;
  switch (type.prim) {
    case "bool":
      return dv.getUint8(addr) !== 0 ? 1 : 0;
    case "i8":
      return dv.getInt8(addr);
    case "u8":
      return dv.getUint8(addr);
    case "i16":
      return dv.getInt16(addr, true);
    case "u16":
      return dv.getUint16(addr, true);
    case "i32":
      return dv.getInt32(addr, true);
    case "u32":
      return dv.getUint32(addr, true);
    case "i64":
      return Number(dv.getBigInt64(addr, true));
    case "u64":
      return Number(dv.getBigUint64(addr, true));
    case "f32":
      return dv.getFloat32(addr, true);
    case "f64":
      return dv.getFloat64(addr, true);
    default:
      return undefined;
  }
}

interface PrintfArgSpec {
  isStr: boolean;
  isLongStr: boolean;
  isFloat: boolean;
  isLongLong: boolean;
  isUnsigned: boolean;
  hasStarWidth: boolean;
  hasStarPrec: boolean;
}

/** Extracts printf specifier kinds in order for both host varargs and `va_list` readers. */
function extractPrintfSpecs(fmt: string): PrintfArgSpec[] {
  const specs: PrintfArgSpec[] = [];
  for (let i = 0; i < fmt.length; i++) {
    if (fmt[i] !== "%") continue;
    if (fmt[i + 1] === "%") {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < fmt.length && "-+ #0".includes(fmt[j]!)) j++;
    let hasStarWidth = false;
    if (fmt[j] === "*") {
      hasStarWidth = true;
      j++;
    } else {
      while (j < fmt.length && fmt[j]! >= "0" && fmt[j]! <= "9") j++;
    }
    let hasStarPrec = false;
    if (fmt[j] === ".") {
      j++;
      if (fmt[j] === "*") {
        hasStarPrec = true;
        j++;
      } else {
        while (j < fmt.length && fmt[j]! >= "0" && fmt[j]! <= "9") j++;
      }
    }
    let longCount = 0;
    while (j < fmt.length && "hlLzjt".includes(fmt[j]!)) {
      if (fmt[j] === "l" || fmt[j] === "L" || fmt[j] === "j") longCount++;
      j++;
    }
    const conv = fmt[j] ?? "";
    specs.push({
      isStr: conv === "s",
      isLongStr: longCount >= 1 && conv === "s",
      isFloat: "fFeEgGaA".includes(conv),
      isLongLong: longCount >= 1 && "diouxX".includes(conv),
      isUnsigned: "ouxXp".includes(conv),
      hasStarWidth,
      hasStarPrec,
    });
    i = j;
  }
  return specs;
}

/** Counts expected printf conversion specifiers returning whether each vararg expects `%s`. */
function extractPrintfStringArgMask(fmt: string): boolean[] {
  const mask: boolean[] = [];
  for (const sp of extractPrintfSpecs(fmt)) {
    if (sp.hasStarWidth) mask.push(false);
    if (sp.hasStarPrec) mask.push(false);
    mask.push(sp.isStr);
  }
  return mask;
}

/** Converts a POSIX Basic Regular Expression (BRE) pattern into a JS-compatible ERE pattern. */
function posixBreToEre(pat: string): string {
  let out = "";
  let inBracket = false;
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]!;
    if (inBracket) {
      out += ch;
      if (ch === "\\" && i + 1 < pat.length) {
        out += pat[++i]!;
      } else if (ch === "]") {
        inBracket = false;
      }
      continue;
    }
    if (ch === "[") {
      inBracket = true;
      out += ch;
      if (i + 1 < pat.length && pat[i + 1] === "^") out += pat[++i]!;
      if (i + 1 < pat.length && pat[i + 1] === "]") out += pat[++i]!;
      continue;
    }
    if (ch === "\\" && i + 1 < pat.length) {
      const nx = pat[i + 1]!;
      if ("(){}+?|".includes(nx)) {
        out += nx;
        i++;
        continue;
      }
      out += ch + nx;
      i++;
      continue;
    }
    if ("(){}+?|".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Collects scanf specifier types in order so host bridge writes directly into WASM addresses. */
function extractScanfSpecifiers(fmt: string): { conv: string; isLong: boolean }[] {
  const specs: { conv: string; isLong: boolean }[] = [];
  for (let fi = 0; fi < fmt.length; fi++) {
    if (fmt[fi] !== "%") continue;
    if (fmt[fi + 1] === "%") {
      fi++;
      continue;
    }
    let j = fi + 1;
    let suppress = false;
    if (fmt[j] === "*") {
      suppress = true;
      j++;
    }
    while (j < fmt.length && fmt[j]! >= "0" && fmt[j]! <= "9") j++;
    let isLong = false;
    while (j < fmt.length && "hlLzjt".includes(fmt[j]!)) {
      if (fmt[j] === "l" || fmt[j] === "L" || fmt[j] === "j") isLong = true;
      j++;
    }
    const conv = fmt[j] ?? "";
    if (conv === "[") {
      j++;
      if (fmt[j] === "^") j++;
      if (fmt[j] === "]") j++;
      while (j < fmt.length && fmt[j] !== "]") j++;
    }
    if (!suppress && conv) {
      specs.push({ conv, isLong });
    }
    fi = j;
  }
  return specs;
}

function resolveFuncIdx(fnPtr: number): number {
  if (fnPtr >= VM_MEM.FUNC_TABLE_BASE && fnPtr < VM_MEM.FUNC_TABLE_BASE + VM_MEM.FUNC_TABLE_MAX * 16) {
    return (fnPtr - VM_MEM.FUNC_TABLE_BASE) >> 4;
  }
  if (fnPtr >= 0 && fnPtr < VM_MEM.FUNC_TABLE_MAX) return fnPtr;
  return -1;
}

export function createWasmCStepFunction(program: CompiledWasmCProgram): CStepFunction {
  const defaultStaticState = new Map<string, number | boolean | string | number[] | Float64Array>();
  const defaultStdlib = new CStdlibRuntime();
  const initializedStaticMaps = new WeakSet<Map<string, number | boolean | string | number[] | Float64Array>>();
  let lastStaticStore: Map<string, number | boolean | string | number[] | Float64Array> = defaultStaticState;

  let activeCtx: CExecutionContext | null = null;
  let activeStdlib: CStdlibRuntime = defaultStdlib;
  let strtokState: { str: string; pos: number; scratchPtr: number } = { str: "", pos: 0, scratchPtr: 0 };
  let atexitHandlers: number[] = [];
  const signalHandlers = new Map<number, number>();
  let tmStaticPtr = 0;
  let localeStaticPtr = 0;
  const fdTable = new Map<number, { path: string; pos: number; flags: number }>();
  let nextFd = 3;
  const dirTable = new Map<number, { entries: { name: string; isDir: boolean }[]; index: number }>();
  let nextDirId = 1;
  let direntStaticPtr = 0;
  const regexTable = new Map<number, { re: RegExp; nosub: boolean }>();
  let nextRegexId = 1;

  let exports!: CVmExports;

  const runAtexitHandlers = () => {
    while (atexitHandlers.length > 0) {
      const fnIdx = atexitHandlers.pop()!;
      exports.vm_invoke_func(fnIdx, 0n, 0n, 0);
    }
  };

  const memView = (): DataView => new DataView(exports.memory.buffer);
  const memBytes = (): Uint8Array => new Uint8Array(exports.memory.buffer);

  const readCString = (addr: number): string => {
    if (addr < VM_MEM.RODATA_BASE) return "";
    const u8 = memBytes();
    const maxLen = Math.min(addr + 65536, u8.length);
    let end = addr;
    while (end < maxLen && u8[end] !== 0) end++;
    return utf8Decoder.decode(u8.subarray(addr, end));
  };

  const writeCString = (addr: number, text: string, maxBytes?: number): number => {
    if (addr < VM_MEM.RODATA_BASE) return 0;
    const u8 = memBytes();
    const encoded = utf8Encoder.encode(text);
    const limit = maxBytes !== undefined ? Math.max(0, maxBytes - 1) : encoded.length;
    const copyLen = Math.min(encoded.length, limit, Math.max(0, u8.length - addr - 1));
    if (copyLen > 0) {
      u8.set(encoded.subarray(0, copyLen), addr);
    }
    if (addr + copyLen < u8.length) {
      u8[addr + copyLen] = 0;
    }
    return copyLen;
  };

  const storeHostReturn = (val: CSimValue | undefined, expectPtr: boolean): void => {
    const dv = memView();
    if (val === undefined) {
      dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
      return;
    }
    if (typeof val === "boolean") {
      dv.setBigInt64(VM_MEM.HOST_RET_ADDR, val ? 1n : 0n, true);
      return;
    }
    if (typeof val === "number") {
      if (expectPtr) {
        dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(val >>> 0), true);
      } else {
        dv.setFloat64(VM_MEM.HOST_RET_ADDR, val, true);
      }
      return;
    }
    dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
  };

  const storeHostReturnTyped = (callName: string, val: CSimValue | undefined, argTags: number[]): void => {
    const dv = memView();
    if (typeof val === "number") {
      if (
        callName === "fopen" ||
        callName === "htons" ||
        callName === "ntohs" ||
        callName === "htonl" ||
        callName === "ntohl" ||
        callName === "abs" ||
        callName === "atoi" ||
        callName === "strspn" ||
        callName === "strcspn" ||
        callName === "clock_gettime" ||
        callName === "gettimeofday" ||
        callName === "fesetround" ||
        callName === "fegetround" ||
        callName === "feraiseexcept" ||
        callName === "fetestexcept" ||
        callName === "feclearexcept" ||
        callName === "feholdexcept" ||
        callName === "feupdateenv" ||
        callName === "sem_init" ||
        callName === "sem_wait" ||
        callName === "sem_trywait" ||
        callName === "sem_post" ||
        callName === "sem_getvalue" ||
        callName === "sem_destroy" ||
        callName === "mtx_init" ||
        callName === "mtx_lock" ||
        callName === "mtx_trylock" ||
        callName === "mtx_unlock" ||
        callName === "mtx_destroy" ||
        callName === "pthread_mutex_init" ||
        callName === "pthread_mutex_lock" ||
        callName === "pthread_mutex_trylock" ||
        callName === "pthread_mutex_unlock" ||
        callName === "pthread_mutex_destroy" ||
        callName === "chdir" ||
        callName === "access" ||
        callName === "unlink" ||
        callName === "rmdir" ||
        callName === "usleep" ||
        callName === "sleep" ||
        callName === "rand" ||
        callName === "srand" ||
        callName === "sscanf" ||
        callName === "scanf" ||
        callName === "fscanf" ||
        callName === "vscanf" ||
        callName === "vfscanf" ||
        callName === "vsscanf" ||
        callName === "printf" ||
        callName === "fprintf" ||
        callName === "sprintf" ||
        callName === "snprintf" ||
        callName === "vprintf" ||
        callName === "vfprintf" ||
        callName === "vsprintf" ||
        callName === "vsnprintf" ||
        callName === "open" ||
        callName === "close" ||
        callName === "read" ||
        callName === "write" ||
        callName === "stat" ||
        callName === "fstat" ||
        callName === "wcslen" ||
        callName === "wcscmp" ||
        callName === "wcsncmp" ||
        callName === "mbstowcs" ||
        callName === "wcstombs" ||
        callName === "puts" ||
        callName === "fputs" ||
        callName === "putchar" ||
        callName === "fclose" ||
        callName === "fwrite" ||
        callName === "fread" ||
        callName === "fflush" ||
        callName === "mktime" ||
        callName === "strftime" ||
        callName === "atexit" ||
        callName === "signal" ||
        callName === "raise" ||
        callName.startsWith("atomic_") ||
        callName === "isnan" ||
        callName === "isinf" ||
        callName === "isfinite" ||
        callName === "signbit" ||
        callName.startsWith("is") ||
        callName === "tolower" ||
        callName === "toupper" ||
        callName === "towlower" ||
        callName === "towupper" ||
        callName === "swprintf" ||
        callName === "wprintf" ||
        callName === "mbrtoc16" ||
        callName === "c16rtomb" ||
        callName === "mbrtoc32" ||
        callName === "c32rtomb" ||
        callName === "opendir" ||
        callName === "readdir" ||
        callName === "closedir" ||
        callName === "rewinddir" ||
        callName === "regcomp" ||
        callName === "regexec" ||
        callName === "regerror" ||
        callName === "regfree" ||
        (callName === "bsearch" && argTags[0] === VM_ARG_TAG.PTR)
      ) {
        dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(Math.trunc(val)), true);
        return;
      }
      if (
        callName === "labs" ||
        callName === "llabs" ||
        callName === "atol" ||
        callName === "atoll" ||
        callName === "strtol" ||
        callName === "strtoll" ||
        callName === "clock" ||
        callName === "time" ||
        callName === "lseek"
      ) {
        dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(Math.trunc(val)), true);
        return;
      }
      dv.setFloat64(VM_MEM.HOST_RET_ADDR, val, true);
      return;
    }
    storeHostReturn(val, false);
  };

  const hostImports: WebAssembly.Imports = {
    env: {
      host_read_port: (portId: number): number => {
        const ctx = activeCtx;
        if (!ctx) return 0;
        const name = program.portNames[portId] ?? "";
        const fn = ctx.inputs ?? ctx.getInput;
        return fn ? fn(name) : 0;
      },
      host_write_port: (portId: number, val: number): void => {
        const ctx = activeCtx;
        if (!ctx) return;
        const name = program.portNames[portId] ?? "";
        ctx.setOutput(name, val);
      },
      host_read_special: (kind: number): number => {
        const ctx = activeCtx;
        if (!ctx) return 0;
        if (kind === 0) return ctx.time;
        if (kind === 1) return ctx.dt;
        return ctx.firstStep ? 1.0 : 0.0;
      },
      host_read_state_real: (idx: number): number => {
        const ctx = activeCtx;
        if (!ctx || idx < 0 || idx >= ctx.statesReal.length) return 0;
        return ctx.statesReal[idx]!;
      },
      host_write_state_real: (idx: number, val: number): void => {
        const ctx = activeCtx;
        if (!ctx || idx < 0 || idx >= ctx.statesReal.length) return;
        ctx.statesReal[idx] = val;
      },
      host_read_state_int: (idx: number): number => {
        const ctx = activeCtx;
        if (!ctx || idx < 0 || idx >= ctx.statesInt.length) return 0;
        return ctx.statesInt[idx]!;
      },
      host_write_state_int: (idx: number, val: number): void => {
        const ctx = activeCtx;
        if (!ctx || idx < 0 || idx >= ctx.statesInt.length) return;
        ctx.statesInt[idx] = val | 0;
      },
      host_on_stmt: (line: number): void => {
        const ctx = activeCtx;
        if (!ctx?.onStatementSync) return;
        const dv = memView();
        const fp = exports.vm_get_fp();
        const snapshot: Record<string, number | boolean | string> = ctx.locals ? { ...ctx.locals } : {};
        for (const g of program.globals) {
          if (g.name.startsWith("__param__")) continue;
          const v = readTypedScalar(dv, VM_MEM.DATA_BASE + g.offset, g.type);
          if (v !== undefined) snapshot[g.name] = v;
        }
        // Scan active stack frame scopes for this line when available
        for (const fn of program.functions) {
          const match = fn.stmtScopes.find((s) => s.line === line);
          if (match) {
            for (const loc of match.locals) {
              const v = readTypedScalar(dv, fp + loc.offset, loc.type);
              if (v !== undefined) snapshot[loc.name] = v;
            }
            break;
          }
        }
        ctx.onStatementSync(line, snapshot);
      },
      host_stdlib_call: (callId: number, argCount: number): number => {
        const callName = program.hostCallNames[callId] ?? "";
        const dv = memView();
        const u8 = memBytes();
        const ctx = activeCtx;
        const stdlib = activeStdlib;
        const simCtx: CSimRuntimeContext = { time: ctx?.time ?? 0, dt: ctx?.dt ?? 0 };

        if (callName === "__get_errno") {
          dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(stdlib.errno | 0), true);
          return 0;
        }

        const argTags: number[] = [];
        const argPtrs: number[] = [];
        const argNums: number[] = [];

        for (let i = 0; i < argCount; i++) {
          const slot = VM_MEM.HOST_ARGS_BASE + i * VM_MEM.HOST_ARG_STRIDE;
          const tag = dv.getInt32(slot + 8, true);
          argTags.push(tag);
          if (tag === VM_ARG_TAG.F64) {
            const v = dv.getFloat64(slot, true);
            argNums.push(v);
            argPtrs.push(Math.trunc(v) >>> 0);
          } else if (tag === VM_ARG_TAG.I64) {
            const v = Number(dv.getBigInt64(slot, true));
            argNums.push(v);
            argPtrs.push(Math.trunc(v) >>> 0);
          } else if (tag === VM_ARG_TAG.U64) {
            const v = Number(dv.getBigUint64(slot, true));
            argNums.push(v);
            argPtrs.push(Math.trunc(v) >>> 0);
          } else if (tag === VM_ARG_TAG.PTR || tag === VM_ARG_TAG.U32) {
            const v = dv.getUint32(slot, true);
            argNums.push(v);
            argPtrs.push(v);
          } else {
            const v = dv.getInt32(slot, true);
            argNums.push(v);
            argPtrs.push(v >>> 0);
          }
        }

        const buildScanfWriter = (fmtStr: string, firstPtrIdx: number, vaApPtr?: number): CSimRuntimeContext => {
          const specs = extractScanfSpecifiers(fmtStr);
          const names: (string | undefined)[] = new Array(firstPtrIdx).fill(undefined);
          for (let i = 0; i < specs.length; i++) names.push(String(i));
          return {
            time: simCtx.time,
            dt: simCtx.dt,
            rawArgNames: names,
            writeVar: (idxStr: string, parsedVal: CSimValue) => {
              const sIdx = Number(idxStr);
              const spec = specs[sIdx];
              const liveDv = memView();
              const destAddr =
                vaApPtr !== undefined
                  ? vaApPtr >= VM_MEM.RODATA_BASE
                    ? liveDv.getUint32(vaApPtr + sIdx * 8, true)
                    : 0
                  : (argPtrs[firstPtrIdx + sIdx] ?? 0);
              if (!spec || destAddr < VM_MEM.RODATA_BASE) return;
              if (spec.conv === "s" || spec.conv === "[") {
                writeCString(destAddr, String(parsedVal));
              } else if (spec.conv === "n") {
                if (spec.isLong) liveDv.setBigInt64(destAddr, BigInt(Math.trunc(Number(parsedVal))), true);
                else liveDv.setInt32(destAddr, Math.trunc(Number(parsedVal)) | 0, true);
              } else if (spec.conv === "c") {
                liveDv.setUint8(destAddr, Number(parsedVal) & 0xff);
              } else if (
                spec.conv === "f" ||
                spec.conv === "F" ||
                spec.conv === "e" ||
                spec.conv === "E" ||
                spec.conv === "g" ||
                spec.conv === "G"
              ) {
                if (spec.isLong) liveDv.setFloat64(destAddr, Number(parsedVal), true);
                else liveDv.setFloat32(destAddr, Math.fround(Number(parsedVal)), true);
              } else if (spec.isLong) {
                liveDv.setBigInt64(destAddr, BigInt(Math.trunc(Number(parsedVal))), true);
              } else {
                liveDv.setInt32(destAddr, Math.trunc(Number(parsedVal)) | 0, true);
              }
            },
          };
        };

        // Handle linear-memory-aware C11/POSIX functions
        switch (callName) {
          case "printf": {
            const fmt = readCString(argPtrs[0] ?? 0);
            const mask = extractPrintfStringArgMask(fmt);
            const jsArgs: CSimValue[] = [fmt];
            for (let i = 1; i < argCount; i++) {
              jsArgs.push(mask[i - 1] && argTags[i] === VM_ARG_TAG.PTR ? readCString(argPtrs[i]!) : argNums[i]!);
            }
            const res = stdlib.call("printf", jsArgs, simCtx);
            storeHostReturnTyped(callName, res, argTags);
            return stdlib.exited ? 1 : 0;
          }
          case "fprintf": {
            const fmt = readCString(argPtrs[1] ?? 0);
            const mask = extractPrintfStringArgMask(fmt);
            const jsArgs: CSimValue[] = [argNums[0] ?? 1, fmt];
            for (let i = 2; i < argCount; i++) {
              jsArgs.push(mask[i - 2] && argTags[i] === VM_ARG_TAG.PTR ? readCString(argPtrs[i]!) : argNums[i]!);
            }
            const res = stdlib.call("fprintf", jsArgs, simCtx);
            storeHostReturnTyped(callName, res, argTags);
            return stdlib.exited ? 1 : 0;
          }
          case "sprintf":
          case "snprintf": {
            const isSn = callName === "snprintf";
            const destPtr = argPtrs[0] ?? 0;
            const maxSize = isSn ? Math.max(0, argNums[1] ?? 0) : Number.POSITIVE_INFINITY;
            const fmtIdx = isSn ? 2 : 1;
            const fmt = readCString(argPtrs[fmtIdx] ?? 0);
            const mask = extractPrintfStringArgMask(fmt);
            let outBuf = "";
            const jsArgs: CSimValue[] = [0, fmt];
            for (let i = fmtIdx + 1; i < argCount; i++) {
              jsArgs.push(
                mask[i - (fmtIdx + 1)] && argTags[i] === VM_ARG_TAG.PTR ? readCString(argPtrs[i]!) : argNums[i]!,
              );
            }
            const capCtx: CSimRuntimeContext = {
              time: simCtx.time,
              dt: simCtx.dt,
              rawArgNames: ["__out"],
              writeVar: (_n, val) => {
                outBuf = String(val);
              },
            };
            const fullLen = stdlib.call("sprintf", jsArgs, capCtx);
            const capped = Number.isFinite(maxSize) ? (maxSize > 0 ? outBuf.slice(0, maxSize - 1) : "") : outBuf;
            if (destPtr >= VM_MEM.RODATA_BASE) {
              writeCString(destPtr, capped);
            }
            storeHostReturnTyped("sprintf", typeof fullLen === "number" ? fullLen : outBuf.length, argTags);
            return 0;
          }
          case "fputs": {
            const text = readCString(argPtrs[0] ?? 0);
            const streamHandle = Math.trunc(argNums[1] ?? 1);
            const res = stdlib.call("fputs", [text, streamHandle], simCtx);
            storeHostReturnTyped(callName, res, argTags);
            return stdlib.exited ? 1 : 0;
          }
          case "puts":
          case "fopen": {
            const jsArgs: CSimValue[] = [];
            for (let i = 0; i < argCount; i++) {
              jsArgs.push(argTags[i] === VM_ARG_TAG.PTR ? readCString(argPtrs[i]!) : argNums[i]!);
            }
            const res = stdlib.call(callName, jsArgs, simCtx);
            storeHostReturnTyped(callName, res, argTags);
            return stdlib.exited ? 1 : 0;
          }
          case "fwrite": {
            const srcPtr = argPtrs[0] ?? 0;
            const sz = Math.max(0, Math.trunc(argNums[1] ?? 1));
            const nmemb = Math.max(0, Math.trunc(argNums[2] ?? 0));
            const stream = Math.trunc(argNums[3] ?? 0);
            const total = sz * nmemb;
            const text =
              srcPtr >= VM_MEM.RODATA_BASE && total > 0
                ? utf8Decoder.decode(u8.subarray(srcPtr, Math.min(u8.length, srcPtr + total)))
                : readCString(srcPtr);
            const res = stdlib.call("fwrite", [text, sz, nmemb, stream], simCtx);
            storeHostReturnTyped(callName, res, argTags);
            return 0;
          }
          case "fread": {
            const destPtr = argPtrs[0] ?? 0;
            const sz = Math.max(0, Math.trunc(argNums[1] ?? 1));
            const nmemb = Math.max(0, Math.trunc(argNums[2] ?? 0));
            const streamHandle = Math.trunc(argNums[3] ?? 0);
            const stream = stdlib.openStreams.get(streamHandle);
            if (!stream || destPtr < VM_MEM.RODATA_BASE || sz === 0 || nmemb === 0) {
              storeHostReturnTyped(callName, 0, argTags);
              return 0;
            }
            const content = stdlib.virtualFiles.get(stream.path) ?? "";
            const totalReq = sz * nmemb;
            const slice = content.slice(stream.pos, stream.pos + totalReq);
            const encoded = utf8Encoder.encode(slice);
            const copyLen = Math.min(encoded.length, u8.length - destPtr);
            u8.set(encoded.subarray(0, copyLen), destPtr);
            stream.pos += slice.length;
            if (stream.pos >= content.length) stream.eof = true;
            storeHostReturnTyped(callName, Math.floor(copyLen / sz), argTags);
            return 0;
          }
          case "fgets": {
            const destPtr = argPtrs[0] ?? 0;
            const maxChars = Math.max(0, Math.trunc(argNums[1] ?? 0));
            const streamHandle = Math.trunc(argNums[2] ?? 0);
            let gotLine = "";
            let eofReached = false;
            const capCtx: CSimRuntimeContext = {
              time: simCtx.time,
              dt: simCtx.dt,
              rawArgNames: ["__line"],
              writeVar: (_n, val) => {
                gotLine = String(val);
              },
            };
            const res = stdlib.call("fgets", [0, maxChars, streamHandle], capCtx);
            if (res === 0) eofReached = true;
            if (!eofReached && destPtr >= VM_MEM.RODATA_BASE) {
              writeCString(destPtr, gotLine, maxChars);
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(destPtr >>> 0), true);
            } else {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            }
            return 0;
          }
          case "scanf": {
            const fmt = readCString(argPtrs[0] ?? 0);
            const res = stdlib.call("scanf", [fmt], buildScanfWriter(fmt, 1));
            storeHostReturnTyped(callName, res, argTags);
            return 0;
          }
          case "sscanf": {
            const input = readCString(argPtrs[0] ?? 0);
            const fmt = readCString(argPtrs[1] ?? 0);
            const res = stdlib.call("sscanf", [input, fmt], buildScanfWriter(fmt, 2));
            storeHostReturnTyped(callName, res, argTags);
            return 0;
          }
          case "fscanf": {
            const stream = Math.trunc(argNums[0] ?? 0);
            const fmt = readCString(argPtrs[1] ?? 0);
            const res = stdlib.call("fscanf", [stream, fmt], buildScanfWriter(fmt, 2));
            storeHostReturnTyped(callName, res, argTags);
            return 0;
          }
          case "vscanf": {
            const fmt = readCString(argPtrs[0] ?? 0);
            const res = stdlib.call("scanf", [fmt], buildScanfWriter(fmt, 1, argPtrs[1] ?? 0));
            storeHostReturnTyped("scanf", res, argTags);
            return 0;
          }
          case "vsscanf": {
            const input = readCString(argPtrs[0] ?? 0);
            const fmt = readCString(argPtrs[1] ?? 0);
            const res = stdlib.call("sscanf", [input, fmt], buildScanfWriter(fmt, 2, argPtrs[2] ?? 0));
            storeHostReturnTyped("sscanf", res, argTags);
            return 0;
          }
          case "vfscanf": {
            const stream = Math.trunc(argNums[0] ?? 0);
            const fmt = readCString(argPtrs[1] ?? 0);
            const res = stdlib.call("fscanf", [stream, fmt], buildScanfWriter(fmt, 2, argPtrs[2] ?? 0));
            storeHostReturnTyped("fscanf", res, argTags);
            return 0;
          }
          case "qsort": {
            const basePtr = argPtrs[0] ?? 0;
            const count = Math.max(0, Math.trunc(argNums[1] ?? 0));
            const elemSize = Math.max(1, Math.trunc(argNums[2] ?? 1));
            const cmpIdx = resolveFuncIdx(argPtrs[3] ?? 0);
            if (basePtr >= VM_MEM.RODATA_BASE && count > 1 && cmpIdx >= 0) {
              const tmp = new Uint8Array(elemSize);
              const swapElems = (i: number, j: number) => {
                if (i === j) return;
                const liveU8 = memBytes();
                const a = basePtr + i * elemSize;
                const b = basePtr + j * elemSize;
                tmp.set(liveU8.subarray(a, a + elemSize));
                liveU8.copyWithin(a, b, b + elemSize);
                liveU8.set(tmp, b);
              };
              const qsortRange = (lo: number, hi: number) => {
                if (lo >= hi) return;
                const pivot = hi;
                let storeIdx = lo;
                for (let k = lo; k < hi; k++) {
                  const cmp = Number(
                    BigInt.asIntN(
                      32,
                      exports.vm_invoke_func(
                        cmpIdx,
                        BigInt(basePtr + k * elemSize),
                        BigInt(basePtr + pivot * elemSize),
                        2,
                      ),
                    ),
                  );
                  if (cmp < 0) {
                    swapElems(k, storeIdx);
                    storeIdx++;
                  }
                }
                swapElems(storeIdx, hi);
                qsortRange(lo, storeIdx - 1);
                qsortRange(storeIdx + 1, hi);
              };
              qsortRange(0, count - 1);
            }
            memView().setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            return 0;
          }
          case "bsearch": {
            const isPtrKey = argTags[0] === VM_ARG_TAG.PTR;
            const basePtr = argPtrs[1] ?? 0;
            const count = Math.max(0, Math.trunc(argNums[2] ?? 0));
            const elemSize = Math.max(1, Math.trunc(argNums[3] ?? 1));
            const cmpIdx = resolveFuncIdx(argPtrs[4] ?? 0);
            let keyPtr = isPtrKey ? (argPtrs[0] ?? 0) : 0;
            let tempAlloc = 0;
            if (!isPtrKey) {
              tempAlloc = exports.vm_alloc(8);
              if (tempAlloc) {
                memView().setFloat64(tempAlloc, argNums[0] ?? 0, true);
                keyPtr = tempAlloc;
              }
            }
            let foundPtr = 0;
            if (keyPtr >= VM_MEM.RODATA_BASE && basePtr >= VM_MEM.RODATA_BASE && count > 0 && cmpIdx >= 0) {
              let lo = 0;
              let hi = count - 1;
              while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                const elemPtr = basePtr + mid * elemSize;
                const cmp = Number(
                  BigInt.asIntN(32, exports.vm_invoke_func(cmpIdx, BigInt(keyPtr), BigInt(elemPtr), 2)),
                );
                if (cmp === 0) {
                  foundPtr = elemPtr;
                  break;
                }
                if (cmp < 0) hi = mid - 1;
                else lo = mid + 1;
              }
            }
            const liveDv = memView();
            if (isPtrKey) {
              liveDv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(foundPtr >>> 0), true);
            } else {
              const val = foundPtr >= VM_MEM.RODATA_BASE ? liveDv.getFloat64(foundPtr, true) : 0.0;
              if (tempAlloc) exports.vm_free(tempAlloc);
              memView().setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
              memView().setFloat64(VM_MEM.HOST_RET_ADDR, val, true);
            }
            return 0;
          }
          case "clock_gettime":
          case "gettimeofday": {
            const targetPtr = callName === "clock_gettime" ? (argPtrs[1] ?? 0) : (argPtrs[0] ?? 0);
            const tSec = Math.floor(ctx?.time ?? 0);
            const frac = (ctx?.time ?? 0) - tSec;
            if (targetPtr >= VM_MEM.RODATA_BASE) {
              dv.setBigInt64(targetPtr, BigInt(tSec), true);
              const sub = callName === "clock_gettime" ? Math.round(frac * 1e9) : Math.round(frac * 1e6);
              dv.setBigInt64(targetPtr + 8, BigInt(sub), true);
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            return 0;
          }
          case "strtok": {
            const sPtr = argPtrs[0] ?? 0;
            const delims = readCString(argPtrs[1] ?? 0);
            if (sPtr !== 0) {
              strtokState.str = readCString(sPtr);
              strtokState.pos = 0;
            }
            const s = strtokState.str;
            while (strtokState.pos < s.length && delims.includes(s[strtokState.pos]!)) {
              strtokState.pos++;
            }
            if (strtokState.pos >= s.length) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
              return 0;
            }
            const start = strtokState.pos;
            while (strtokState.pos < s.length && !delims.includes(s[strtokState.pos]!)) {
              strtokState.pos++;
            }
            const tok = s.slice(start, strtokState.pos);
            if (strtokState.pos < s.length) strtokState.pos++;
            const outPtr = exports.vm_alloc(utf8Encoder.encode(tok).length + 4);
            if (outPtr !== 0) {
              writeCString(outPtr, tok);
            }
            memView().setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(outPtr >>> 0), true);
            return 0;
          }
          case "strspn":
          case "strcspn":
          case "atoi":
          case "atol":
          case "atoll":
          case "atof": {
            const jsArgs: CSimValue[] = [];
            for (let i = 0; i < argCount; i++) {
              jsArgs.push(argTags[i] === VM_ARG_TAG.PTR ? readCString(argPtrs[i]!) : argNums[i]!);
            }
            const res = stdlib.call(callName, jsArgs, simCtx);
            storeHostReturnTyped(callName, res, argTags);
            return 0;
          }
          case "strchr":
          case "strrchr":
          case "strstr": {
            const hayPtr = argPtrs[0] ?? 0;
            if (hayPtr < VM_MEM.RODATA_BASE) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
              return 0;
            }
            const hay = readCString(hayPtr);
            if (callName === "strstr") {
              const needle = readCString(argPtrs[1] ?? 0);
              const idx = hay.indexOf(needle);
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, idx >= 0 ? BigInt((hayPtr + idx) >>> 0) : 0n, true);
            } else {
              const ch = String.fromCharCode((argNums[1] ?? 0) & 0xff);
              const idx = callName === "strrchr" ? hay.lastIndexOf(ch) : hay.indexOf(ch);
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, idx >= 0 ? BigInt((hayPtr + idx) >>> 0) : 0n, true);
            }
            return 0;
          }
          case "strtol":
          case "strtoul":
          case "strtoll":
          case "strtod": {
            const s = readCString(argPtrs[0] ?? 0);
            const endPtrPtr = argPtrs[1] ?? 0;
            const res = stdlib.call(callName, callName === "strtod" ? [s, 0] : [s, 0, argNums[2] ?? 10], simCtx);
            if (endPtrPtr >= VM_MEM.RODATA_BASE) {
              dv.setUint32(endPtrPtr, (argPtrs[0] ?? 0) + s.trimStart().length, true);
            }
            storeHostReturnTyped(callName, res, argTags);
            return 0;
          }
          case "getcwd": {
            const bufPtr = argPtrs[0] ?? 0;
            const size = Math.max(0, Math.trunc(argNums[1] ?? 0));
            let cwdStr = "/";
            const res = stdlib.call("getcwd", [0, size], {
              time: simCtx.time,
              dt: simCtx.dt,
              rawArgNames: ["__cwd"],
              writeVar: (_n, val) => {
                cwdStr = String(val);
              },
            });
            if (res !== 0 && bufPtr >= VM_MEM.RODATA_BASE) {
              writeCString(bufPtr, cwdStr, size);
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(bufPtr >>> 0), true);
            } else {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            }
            return 0;
          }
          case "chdir":
          case "access":
          case "unlink":
          case "rmdir":
          case "__ms_assert_fail": {
            const jsArgs: CSimValue[] = [];
            for (let i = 0; i < argCount; i++) {
              jsArgs.push(argTags[i] === VM_ARG_TAG.PTR ? readCString(argPtrs[i]!) : argNums[i]!);
            }
            const res = stdlib.call(callName, jsArgs, simCtx);
            storeHostReturnTyped(callName, res, argTags);
            return 0;
          }
          case "sem_getvalue": {
            const semKey = String(argPtrs[0] ?? 0);
            const outPtr = argPtrs[1] ?? 0;
            const val = stdlib.semaphores.get(semKey) ?? 0;
            if (outPtr >= VM_MEM.RODATA_BASE) {
              dv.setInt32(outPtr, val | 0, true);
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            return 0;
          }
          case "localtime":
          case "gmtime": {
            const tPtr = argPtrs[0] ?? 0;
            const epochSec = tPtr >= VM_MEM.RODATA_BASE ? Number(dv.getBigInt64(tPtr, true)) : 0;
            const d = new Date(epochSec * 1000);
            if (!tmStaticPtr) {
              tmStaticPtr = exports.vm_alloc(40);
            }
            if (tmStaticPtr >= VM_MEM.RODATA_BASE) {
              const liveDv = memView();
              const isUtc = callName === "gmtime";
              const year = isUtc ? d.getUTCFullYear() : d.getFullYear();
              const mon = isUtc ? d.getUTCMonth() : d.getMonth();
              const day = isUtc ? d.getUTCDate() : d.getDate();
              const hour = isUtc ? d.getUTCHours() : d.getHours();
              const min = isUtc ? d.getUTCMinutes() : d.getMinutes();
              const sec = isUtc ? d.getUTCSeconds() : d.getSeconds();
              const wday = isUtc ? d.getUTCDay() : d.getDay();
              const startOfYear = Date.UTC(year, 0, 1);
              const curUtc = Date.UTC(year, mon, day);
              const yday = Math.max(0, Math.floor((curUtc - startOfYear) / 86400000));
              liveDv.setInt32(tmStaticPtr, sec, true);
              liveDv.setInt32(tmStaticPtr + 4, min, true);
              liveDv.setInt32(tmStaticPtr + 8, hour, true);
              liveDv.setInt32(tmStaticPtr + 12, day, true);
              liveDv.setInt32(tmStaticPtr + 16, mon, true);
              liveDv.setInt32(tmStaticPtr + 20, year - 1900, true);
              liveDv.setInt32(tmStaticPtr + 24, wday, true);
              liveDv.setInt32(tmStaticPtr + 28, yday, true);
              liveDv.setInt32(tmStaticPtr + 32, 0, true);
            }
            memView().setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(tmStaticPtr >>> 0), true);
            return 0;
          }
          case "mktime": {
            const tmPtr = argPtrs[0] ?? 0;
            if (tmPtr < VM_MEM.RODATA_BASE) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, -1n, true);
              return 0;
            }
            const sec = dv.getInt32(tmPtr, true);
            const min = dv.getInt32(tmPtr + 4, true);
            const hour = dv.getInt32(tmPtr + 8, true);
            const day = dv.getInt32(tmPtr + 12, true);
            const mon = dv.getInt32(tmPtr + 16, true);
            const year = dv.getInt32(tmPtr + 20, true) + 1900;
            const d = new Date(year, mon, day, hour, min, sec);
            const ydayStart = Date.UTC(d.getFullYear(), 0, 1);
            const curDay = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
            dv.setInt32(tmPtr, d.getSeconds(), true);
            dv.setInt32(tmPtr + 4, d.getMinutes(), true);
            dv.setInt32(tmPtr + 8, d.getHours(), true);
            dv.setInt32(tmPtr + 12, d.getDate(), true);
            dv.setInt32(tmPtr + 16, d.getMonth(), true);
            dv.setInt32(tmPtr + 20, d.getFullYear() - 1900, true);
            dv.setInt32(tmPtr + 24, d.getDay(), true);
            dv.setInt32(tmPtr + 28, Math.max(0, Math.floor((curDay - ydayStart) / 86400000)), true);
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(Math.floor(d.getTime() / 1000)), true);
            return 0;
          }
          case "strftime": {
            const destPtr = argPtrs[0] ?? 0;
            const maxLen = Math.max(0, Math.trunc(argNums[1] ?? 0));
            const fmt = readCString(argPtrs[2] ?? 0);
            const tmPtr = argPtrs[3] ?? 0;
            if (destPtr < VM_MEM.RODATA_BASE || tmPtr < VM_MEM.RODATA_BASE || maxLen === 0) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
              return 0;
            }
            const pad2 = (n: number): string => String(Math.abs(n) | 0).padStart(2, "0");
            const sec = dv.getInt32(tmPtr, true);
            const min = dv.getInt32(tmPtr + 4, true);
            const hour = dv.getInt32(tmPtr + 8, true);
            const mday = dv.getInt32(tmPtr + 12, true);
            const mon = dv.getInt32(tmPtr + 16, true);
            const year = dv.getInt32(tmPtr + 20, true) + 1900;
            const wday = dv.getInt32(tmPtr + 24, true);
            const yday = dv.getInt32(tmPtr + 28, true);
            let out = "";
            for (let i = 0; i < fmt.length; i++) {
              const ch = fmt[i]!;
              if (ch !== "%" || i + 1 >= fmt.length) {
                out += ch;
                continue;
              }
              const sp = fmt[++i]!;
              switch (sp) {
                case "Y":
                  out += String(year).padStart(4, "0");
                  break;
                case "y":
                  out += pad2(year % 100);
                  break;
                case "m":
                  out += pad2(mon + 1);
                  break;
                case "d":
                  out += pad2(mday);
                  break;
                case "H":
                  out += pad2(hour);
                  break;
                case "M":
                  out += pad2(min);
                  break;
                case "S":
                  out += pad2(sec);
                  break;
                case "w":
                  out += String(wday);
                  break;
                case "j":
                  out += String(yday + 1).padStart(3, "0");
                  break;
                case "F":
                  out += `${String(year).padStart(4, "0")}-${pad2(mon + 1)}-${pad2(mday)}`;
                  break;
                case "T":
                  out += `${pad2(hour)}:${pad2(min)}:${pad2(sec)}`;
                  break;
                case "%":
                  out += "%";
                  break;
                default:
                  out += `%${sp}`;
                  break;
              }
            }
            if (utf8Encoder.encode(out).length >= maxLen) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
              return 0;
            }
            const written = writeCString(destPtr, out, maxLen);
            memView().setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(written), true);
            return 0;
          }
          case "atexit": {
            const fnIdx = resolveFuncIdx(argPtrs[0] ?? 0);
            if (fnIdx >= 0) {
              atexitHandlers.push(fnIdx);
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            } else {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, -1n, true);
            }
            return 0;
          }
          case "exit": {
            runAtexitHandlers();
            const code = Math.trunc(argNums[0] ?? 0);
            stdlib.call("exit", [code], simCtx);
            memView().setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            return 1;
          }
          case "signal": {
            const sig = Math.trunc(argNums[0] ?? 0);
            const hPtr = argPtrs[1] ?? 0;
            const prev = signalHandlers.get(sig) ?? 0;
            if (hPtr === 0) signalHandlers.delete(sig);
            else signalHandlers.set(sig, hPtr);
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(prev >>> 0), true);
            return 0;
          }
          case "raise": {
            const sig = Math.trunc(argNums[0] ?? 0);
            const hPtr = signalHandlers.get(sig) ?? 0;
            if (hPtr > 1) {
              const fnIdx = resolveFuncIdx(hPtr);
              if (fnIdx >= 0) {
                exports.vm_invoke_func(fnIdx, BigInt(sig), 0n, 1);
              }
            }
            memView().setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            return 0;
          }
          case "atomic_load":
          case "atomic_load_explicit": {
            const ptr = argPtrs[0] ?? 0;
            const val = ptr >= VM_MEM.RODATA_BASE ? dv.getInt32(ptr, true) : 0;
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(val), true);
            return 0;
          }
          case "atomic_store":
          case "atomic_store_explicit": {
            const ptr = argPtrs[0] ?? 0;
            const val = Math.trunc(argNums[1] ?? 0) | 0;
            if (ptr >= VM_MEM.RODATA_BASE) dv.setInt32(ptr, val, true);
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            return 0;
          }
          case "atomic_exchange":
          case "atomic_exchange_explicit":
          case "atomic_fetch_add":
          case "atomic_fetch_add_explicit":
          case "atomic_fetch_sub":
          case "atomic_fetch_sub_explicit":
          case "atomic_fetch_or":
          case "atomic_fetch_or_explicit":
          case "atomic_fetch_and":
          case "atomic_fetch_and_explicit":
          case "atomic_fetch_xor":
          case "atomic_fetch_xor_explicit": {
            const ptr = argPtrs[0] ?? 0;
            const operand = Math.trunc(argNums[1] ?? 0) | 0;
            const old = ptr >= VM_MEM.RODATA_BASE ? dv.getInt32(ptr, true) : 0;
            let next = old;
            if (callName.startsWith("atomic_exchange")) next = operand;
            else if (callName.startsWith("atomic_fetch_add")) next = (old + operand) | 0;
            else if (callName.startsWith("atomic_fetch_sub")) next = (old - operand) | 0;
            else if (callName.startsWith("atomic_fetch_or")) next = old | operand;
            else if (callName.startsWith("atomic_fetch_and")) next = old & operand;
            else if (callName.startsWith("atomic_fetch_xor")) next = old ^ operand;
            if (ptr >= VM_MEM.RODATA_BASE) dv.setInt32(ptr, next, true);
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(old), true);
            return 0;
          }
          case "atomic_compare_exchange_strong":
          case "atomic_compare_exchange_strong_explicit":
          case "atomic_compare_exchange_weak":
          case "atomic_compare_exchange_weak_explicit": {
            const objPtr = argPtrs[0] ?? 0;
            const expPtr = argPtrs[1] ?? 0;
            const desired = Math.trunc(argNums[2] ?? 0) | 0;
            if (objPtr < VM_MEM.RODATA_BASE || expPtr < VM_MEM.RODATA_BASE) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
              return 0;
            }
            const cur = dv.getInt32(objPtr, true);
            const exp = dv.getInt32(expPtr, true);
            if (cur === exp) {
              dv.setInt32(objPtr, desired, true);
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 1n, true);
            } else {
              dv.setInt32(expPtr, cur, true);
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            }
            return 0;
          }
          case "vprintf":
          case "vfprintf":
          case "vsprintf":
          case "vsnprintf": {
            const readVaArgs = (fmt: string, apPtr: number): CSimValue[] => {
              const outArgs: CSimValue[] = [];
              if (apPtr < VM_MEM.RODATA_BASE) return outArgs;
              const liveDv = memView();
              let slot = 0;
              for (const sp of extractPrintfSpecs(fmt)) {
                if (sp.hasStarWidth) {
                  outArgs.push(liveDv.getInt32(apPtr + slot * 8, true));
                  slot++;
                }
                if (sp.hasStarPrec) {
                  outArgs.push(liveDv.getInt32(apPtr + slot * 8, true));
                  slot++;
                }
                const sAddr = apPtr + slot * 8;
                if (sp.isStr) {
                  outArgs.push(readCString(liveDv.getUint32(sAddr, true)));
                } else if (sp.isFloat) {
                  outArgs.push(liveDv.getFloat64(sAddr, true));
                } else if (sp.isLongLong) {
                  outArgs.push(
                    Number(sp.isUnsigned ? liveDv.getBigUint64(sAddr, true) : liveDv.getBigInt64(sAddr, true)),
                  );
                } else if (sp.isUnsigned) {
                  outArgs.push(liveDv.getUint32(sAddr, true));
                } else {
                  outArgs.push(liveDv.getInt32(sAddr, true));
                }
                slot++;
              }
              return outArgs;
            };

            if (callName === "vprintf") {
              const fmt = readCString(argPtrs[0] ?? 0);
              const res = stdlib.call("printf", [fmt, ...readVaArgs(fmt, argPtrs[1] ?? 0)], simCtx);
              storeHostReturnTyped("printf", res, argTags);
              return 0;
            }
            if (callName === "vfprintf") {
              const stream = Math.trunc(argNums[0] ?? 1);
              const fmt = readCString(argPtrs[1] ?? 0);
              const res = stdlib.call("fprintf", [stream, fmt, ...readVaArgs(fmt, argPtrs[2] ?? 0)], simCtx);
              storeHostReturnTyped("fprintf", res, argTags);
              return 0;
            }
            const isSn = callName === "vsnprintf";
            const destPtr = argPtrs[0] ?? 0;
            const maxSize = isSn ? Math.max(0, argNums[1] ?? 0) : Number.POSITIVE_INFINITY;
            const fmtIdx = isSn ? 2 : 1;
            const fmt = readCString(argPtrs[fmtIdx] ?? 0);
            const apPtr = argPtrs[fmtIdx + 1] ?? 0;
            let outBuf = "";
            const fullLen = stdlib.call("sprintf", [0, fmt, ...readVaArgs(fmt, apPtr)], {
              time: simCtx.time,
              dt: simCtx.dt,
              rawArgNames: ["__out"],
              writeVar: (_n, val) => {
                outBuf = String(val);
              },
            });
            const capped = Number.isFinite(maxSize) ? (maxSize > 0 ? outBuf.slice(0, maxSize - 1) : "") : outBuf;
            if (destPtr >= VM_MEM.RODATA_BASE) {
              writeCString(destPtr, capped);
            }
            storeHostReturnTyped("sprintf", typeof fullLen === "number" ? fullLen : outBuf.length, argTags);
            return 0;
          }
          case "open": {
            const rawPath = readCString(argPtrs[0] ?? 0);
            let curDir = "/";
            stdlib.call("getcwd", [0, 1024], {
              time: simCtx.time,
              dt: simCtx.dt,
              rawArgNames: ["__cwd"],
              writeVar: (_n, val) => {
                curDir = String(val);
              },
            });
            const path = rawPath.startsWith("/") ? rawPath : `${curDir === "/" ? "" : curDir}/${rawPath}`;
            const flags = Math.trunc(argNums[1] ?? 0);
            const oCreat = (flags & 0x40) !== 0;
            const oTrunc = (flags & 0x200) !== 0;
            const oAppend = (flags & 0x400) !== 0;
            if (!stdlib.virtualFiles.has(path)) {
              if (!oCreat) {
                stdlib.errno = 2;
                dv.setBigInt64(VM_MEM.HOST_RET_ADDR, -1n, true);
                return 0;
              }
              stdlib.virtualFiles.set(path, "");
            } else if (oTrunc) {
              stdlib.virtualFiles.set(path, "");
            }
            const initBytes = utf8Encoder.encode(stdlib.virtualFiles.get(path) ?? "");
            const fd = nextFd++;
            fdTable.set(fd, { path, pos: oAppend ? initBytes.length : 0, flags });
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(fd), true);
            return 0;
          }
          case "close": {
            const fd = Math.trunc(argNums[0] ?? -1);
            const ok = fd >= 3 && fdTable.delete(fd);
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, ok ? 0n : -1n, true);
            return 0;
          }
          case "read": {
            const fd = Math.trunc(argNums[0] ?? -1);
            const bufPtr = argPtrs[1] ?? 0;
            const count = Math.max(0, Math.trunc(argNums[2] ?? 0));
            const entry = fdTable.get(fd);
            if (!entry || bufPtr < VM_MEM.RODATA_BASE) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, -1n, true);
              return 0;
            }
            const fileBytes = utf8Encoder.encode(stdlib.virtualFiles.get(entry.path) ?? "");
            const avail = Math.max(0, fileBytes.length - entry.pos);
            const n = Math.min(count, avail, Math.max(0, u8.length - bufPtr));
            if (n > 0) {
              u8.set(fileBytes.subarray(entry.pos, entry.pos + n), bufPtr);
              entry.pos += n;
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(n), true);
            return 0;
          }
          case "write": {
            const fd = Math.trunc(argNums[0] ?? -1);
            const bufPtr = argPtrs[1] ?? 0;
            const count = Math.max(0, Math.trunc(argNums[2] ?? 0));
            if (bufPtr < VM_MEM.RODATA_BASE) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, -1n, true);
              return 0;
            }
            const slice = u8.subarray(bufPtr, Math.min(u8.length, bufPtr + count));
            if (fd === 1 || fd === 2) {
              const txt = utf8Decoder.decode(slice);
              if (fd === 1) stdlib.stdout.push(txt);
              else stdlib.stderr.push(txt);
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(slice.length), true);
              return 0;
            }
            const entry = fdTable.get(fd);
            if (!entry) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, -1n, true);
              return 0;
            }
            const curBytes = utf8Encoder.encode(stdlib.virtualFiles.get(entry.path) ?? "");
            const endPos = entry.pos + slice.length;
            const nextBytes = new Uint8Array(Math.max(curBytes.length, endPos));
            nextBytes.set(curBytes, 0);
            nextBytes.set(slice, entry.pos);
            stdlib.virtualFiles.set(entry.path, utf8Decoder.decode(nextBytes));
            entry.pos = endPos;
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(slice.length), true);
            return 0;
          }
          case "lseek": {
            const fd = Math.trunc(argNums[0] ?? -1);
            const offset = Math.trunc(argNums[1] ?? 0);
            const whence = Math.trunc(argNums[2] ?? 0);
            const entry = fdTable.get(fd);
            if (!entry) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, -1n, true);
              return 0;
            }
            const fileLen = utf8Encoder.encode(stdlib.virtualFiles.get(entry.path) ?? "").length;
            const nextPos = whence === 0 ? offset : whence === 1 ? entry.pos + offset : fileLen + offset;
            if (nextPos < 0) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, -1n, true);
              return 0;
            }
            entry.pos = nextPos;
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(nextPos), true);
            return 0;
          }
          case "stat":
          case "fstat": {
            let fileContent: string | undefined;
            if (callName === "stat") {
              const rawPath = readCString(argPtrs[0] ?? 0);
              let curDir = "/";
              stdlib.call("getcwd", [0, 1024], {
                time: simCtx.time,
                dt: simCtx.dt,
                rawArgNames: ["__cwd"],
                writeVar: (_n, val) => {
                  curDir = String(val);
                },
              });
              const path = rawPath.startsWith("/") ? rawPath : `${curDir === "/" ? "" : curDir}/${rawPath}`;
              fileContent = stdlib.virtualFiles.get(path);
            } else {
              const entry = fdTable.get(Math.trunc(argNums[0] ?? -1));
              if (entry) fileContent = stdlib.virtualFiles.get(entry.path);
            }
            const statPtr = argPtrs[1] ?? 0;
            if (fileContent === undefined || statPtr < VM_MEM.RODATA_BASE) {
              stdlib.errno = 2;
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, -1n, true);
              return 0;
            }
            const byteLen = utf8Encoder.encode(fileContent).length;
            dv.setBigUint64(statPtr, 1n, true); // st_dev
            dv.setBigUint64(statPtr + 8, 1n, true); // st_ino
            dv.setUint32(statPtr + 16, 0o100644, true); // st_mode (S_IFREG | 0644)
            dv.setUint32(statPtr + 20, 1, true); // st_nlink
            dv.setBigInt64(statPtr + 32, BigInt(byteLen), true); // st_size
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            return 0;
          }
          case "setlocale": {
            if (!localeStaticPtr) {
              localeStaticPtr = exports.vm_alloc(8);
              if (localeStaticPtr) writeCString(localeStaticPtr, "C");
            }
            memView().setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(localeStaticPtr >>> 0), true);
            return 0;
          }
          case "wcslen": {
            const p = argPtrs[0] ?? 0;
            let len = 0;
            if (p >= VM_MEM.RODATA_BASE) {
              while (dv.getUint32(p + len * 4, true) !== 0 && len < 65536) len++;
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(len), true);
            return 0;
          }
          case "wcscmp":
          case "wcsncmp": {
            const a = argPtrs[0] ?? 0;
            const b = argPtrs[1] ?? 0;
            const limit = callName === "wcsncmp" ? Math.max(0, Math.trunc(argNums[2] ?? 0)) : 65536;
            let cmp = 0;
            if (a >= VM_MEM.RODATA_BASE && b >= VM_MEM.RODATA_BASE) {
              for (let i = 0; i < limit; i++) {
                const ca = dv.getUint32(a + i * 4, true);
                const cb = dv.getUint32(b + i * 4, true);
                if (ca !== cb) {
                  cmp = ca < cb ? -1 : 1;
                  break;
                }
                if (ca === 0) break;
              }
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(cmp), true);
            return 0;
          }
          case "wcscpy":
          case "wcsncpy":
          case "wcscat": {
            const dst = argPtrs[0] ?? 0;
            const src = argPtrs[1] ?? 0;
            const limit = callName === "wcsncpy" ? Math.max(0, Math.trunc(argNums[2] ?? 0)) : 65536;
            if (dst >= VM_MEM.RODATA_BASE && src >= VM_MEM.RODATA_BASE) {
              let dstOff = 0;
              if (callName === "wcscat") {
                while (dv.getUint32(dst + dstOff * 4, true) !== 0 && dstOff < 65536) dstOff++;
              }
              let i = 0;
              while (i < limit) {
                const ch = dv.getUint32(src + i * 4, true);
                dv.setUint32(dst + (dstOff + i) * 4, ch, true);
                i++;
                if (ch === 0) break;
              }
              if (callName === "wcsncpy") {
                while (i < limit) {
                  dv.setUint32(dst + (dstOff + i) * 4, 0, true);
                  i++;
                }
              }
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(dst >>> 0), true);
            return 0;
          }
          case "mbstowcs": {
            const dst = argPtrs[0] ?? 0;
            const src = argPtrs[1] ?? 0;
            const n = Math.max(0, Math.trunc(argNums[2] ?? 0));
            const str = readCString(src);
            const cps = Array.from(str).map((c) => c.codePointAt(0) ?? 0);
            if (dst === 0) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(cps.length), true);
              return 0;
            }
            const writeCount = Math.min(n, cps.length);
            for (let i = 0; i < writeCount; i++) {
              dv.setUint32(dst + i * 4, cps[i]!, true);
            }
            if (writeCount < n) dv.setUint32(dst + writeCount * 4, 0, true);
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(writeCount), true);
            return 0;
          }
          case "wcstombs": {
            const dst = argPtrs[0] ?? 0;
            const src = argPtrs[1] ?? 0;
            const n = Math.max(0, Math.trunc(argNums[2] ?? 0));
            const cps: number[] = [];
            if (src >= VM_MEM.RODATA_BASE) {
              for (let i = 0; i < 65536; i++) {
                const cp = dv.getUint32(src + i * 4, true);
                if (cp === 0) break;
                cps.push(cp);
              }
            }
            const encoded = utf8Encoder.encode(String.fromCodePoint(...cps));
            if (dst === 0) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(encoded.length), true);
              return 0;
            }
            const copyLen = Math.min(n, encoded.length);
            if (copyLen > 0) u8.set(encoded.subarray(0, copyLen), dst);
            if (copyLen < n) u8[dst + copyLen] = 0;
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(copyLen), true);
            return 0;
          }
          case "opendir": {
            const rawPath = readCString(argPtrs[0] ?? 0).trim();
            if (!rawPath) {
              stdlib.errno = 2;
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
              return 0;
            }
            let curDir = "/";
            stdlib.call("getcwd", [0, 1024], {
              time: simCtx.time,
              dt: simCtx.dt,
              rawArgNames: ["__cwd"],
              writeVar: (_n, val) => {
                curDir = String(val);
              },
            });
            let normPath = rawPath.startsWith("/") ? rawPath : `${curDir === "/" ? "" : curDir}/${rawPath}`;
            if (normPath.length > 1 && normPath.endsWith("/")) {
              normPath = normPath.slice(0, -1);
            }
            const prefix = normPath === "/" ? "/" : `${normPath}/`;
            const entryMap = new Map<string, boolean>();
            for (const filePath of stdlib.virtualFiles.keys()) {
              if (!filePath.startsWith(prefix)) continue;
              const rest = filePath.slice(prefix.length);
              if (!rest) continue;
              const slashIdx = rest.indexOf("/");
              const childName = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
              const isDir = slashIdx >= 0;
              entryMap.set(childName, Boolean(entryMap.get(childName)) || isDir);
            }
            if (entryMap.size === 0 && normPath !== "/") {
              stdlib.errno = 2;
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
              return 0;
            }
            const entries = Array.from(entryMap.entries())
              .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
              .map(([name, isDir]) => ({ name, isDir }));
            const id = nextDirId++;
            dirTable.set(id, { entries, index: 0 });
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(id), true);
            return 0;
          }
          case "readdir": {
            const dirId = Math.trunc(argNums[0] ?? 0);
            const dir = dirTable.get(dirId);
            if (!dir || dir.index >= dir.entries.length) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
              return 0;
            }
            const entryIdx = dir.index++;
            const entry = dir.entries[entryIdx]!;
            if (!direntStaticPtr) {
              direntStaticPtr = exports.vm_alloc(264);
            }
            if (direntStaticPtr >= VM_MEM.RODATA_BASE) {
              const liveDv = memView();
              const liveU8 = memBytes();
              liveU8.fill(0, direntStaticPtr, direntStaticPtr + 264);
              liveDv.setUint32(direntStaticPtr, entryIdx + 1, true); // d_ino
              liveDv.setUint8(direntStaticPtr + 4, entry.isDir ? 4 : 8); // DT_DIR=4, DT_REG=8
              writeCString(direntStaticPtr + 5, entry.name, 256);
              liveDv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(direntStaticPtr >>> 0), true);
            } else {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            }
            return 0;
          }
          case "rewinddir": {
            const dirId = Math.trunc(argNums[0] ?? 0);
            const dir = dirTable.get(dirId);
            if (dir) dir.index = 0;
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            return 0;
          }
          case "closedir": {
            const dirId = Math.trunc(argNums[0] ?? 0);
            const deleted = dirTable.delete(dirId);
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, deleted ? 0n : -1n, true);
            return 0;
          }
          case "regcomp": {
            const pregPtr = argPtrs[0] ?? 0;
            const rawPattern = readCString(argPtrs[1] ?? 0);
            const cflags = Math.trunc(argNums[2] ?? 0);
            const pattern = (cflags & 1) !== 0 ? rawPattern : posixBreToEre(rawPattern);
            if (pregPtr < VM_MEM.RODATA_BASE) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 2n, true);
              return 0;
            }
            const flags = `d${(cflags & 2) !== 0 ? "i" : ""}${(cflags & 8) !== 0 ? "m" : ""}`;
            try {
              const re = new RegExp(pattern, flags);
              const subProbe = new RegExp(`(?:${pattern})|`, flags).exec("");
              const nsub = subProbe ? Math.max(0, subProbe.length - 1) : 0;
              const id = nextRegexId++;
              regexTable.set(id, { re, nosub: (cflags & 4) !== 0 });
              dv.setUint32(pregPtr, nsub >>> 0, true);
              dv.setUint32(pregPtr + 4, id >>> 0, true);
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            } catch {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 2n, true);
            }
            return 0;
          }
          case "regexec": {
            const pregPtr = argPtrs[0] ?? 0;
            const inputStr = readCString(argPtrs[1] ?? 0);
            const nmatch = Math.max(0, Math.trunc(argNums[2] ?? 0));
            const pmatchPtr = argPtrs[3] ?? 0;
            if (pregPtr < VM_MEM.RODATA_BASE) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 1n, true);
              return 0;
            }
            const id = dv.getUint32(pregPtr + 4, true);
            const entry = regexTable.get(id);
            if (!entry) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 1n, true);
              return 0;
            }
            const match = entry.re.exec(inputStr);
            if (!match) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 1n, true);
              return 0;
            }
            if (!entry.nosub && pmatchPtr >= VM_MEM.RODATA_BASE && nmatch > 0) {
              const indices = (match as unknown as { indices?: ([number, number] | undefined)[] }).indices;
              for (let k = 0; k < nmatch; k++) {
                const pair = indices?.[k];
                if (pair) {
                  dv.setInt32(pmatchPtr + k * 8, pair[0], true);
                  dv.setInt32(pmatchPtr + k * 8 + 4, pair[1], true);
                } else {
                  dv.setInt32(pmatchPtr + k * 8, -1, true);
                  dv.setInt32(pmatchPtr + k * 8 + 4, -1, true);
                }
              }
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            return 0;
          }
          case "regerror": {
            const errCode = Math.trunc(argNums[0] ?? 0);
            const bufPtr = argPtrs[2] ?? 0;
            const bufSize = Math.max(0, Math.trunc(argNums[3] ?? 0));
            const msg = errCode === 0 ? "Success" : errCode === 1 ? "No match" : "Regex error";
            if (bufPtr >= VM_MEM.RODATA_BASE && bufSize > 0) {
              writeCString(bufPtr, msg, bufSize);
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(msg.length + 1), true);
            return 0;
          }
          case "regfree": {
            const pregPtr = argPtrs[0] ?? 0;
            if (pregPtr >= VM_MEM.RODATA_BASE) {
              const id = dv.getUint32(pregPtr + 4, true);
              regexTable.delete(id);
              dv.setUint32(pregPtr, 0, true);
              dv.setUint32(pregPtr + 4, 0, true);
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            return 0;
          }
          case "iswalpha":
          case "iswdigit":
          case "iswalnum":
          case "iswspace":
          case "iswupper":
          case "iswlower":
          case "iswxdigit":
          case "iswpunct":
          case "iswprint":
          case "towlower":
          case "towupper": {
            const wc = Math.trunc(argNums[0] ?? -1);
            let outVal = 0;
            if (wc < 0 || wc > 0x10ffff) {
              outVal = callName === "towlower" || callName === "towupper" ? wc : 0;
            } else {
              const ch = String.fromCodePoint(wc);
              switch (callName) {
                case "iswalpha":
                  outVal = /\p{L}/u.test(ch) ? 1 : 0;
                  break;
                case "iswdigit":
                  outVal = wc >= 48 && wc <= 57 ? 1 : 0;
                  break;
                case "iswalnum":
                  outVal = /[\p{L}\p{N}]/u.test(ch) ? 1 : 0;
                  break;
                case "iswspace":
                  outVal = /\s/u.test(ch) ? 1 : 0;
                  break;
                case "iswupper":
                  outVal = /\p{Lu}/u.test(ch) ? 1 : 0;
                  break;
                case "iswlower":
                  outVal = /\p{Ll}/u.test(ch) ? 1 : 0;
                  break;
                case "iswxdigit":
                  outVal = (wc >= 48 && wc <= 57) || (wc >= 65 && wc <= 70) || (wc >= 97 && wc <= 102) ? 1 : 0;
                  break;
                case "iswpunct":
                  outVal = /[\p{P}\p{S}]/u.test(ch) ? 1 : 0;
                  break;
                case "iswprint":
                  outVal = wc >= 0x20 && wc !== 0x7f && !/\p{C}/u.test(ch) ? 1 : 0;
                  break;
                case "towlower":
                  outVal = ch.toLowerCase().codePointAt(0) ?? wc;
                  break;
                case "towupper":
                  outVal = ch.toUpperCase().codePointAt(0) ?? wc;
                  break;
              }
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(outVal), true);
            return 0;
          }
          case "__ms_cexp":
          case "__ms_clog":
          case "__ms_csin":
          case "__ms_ccos":
          case "__ms_ctan":
          case "__ms_csqrt":
          case "__ms_cpow": {
            const dstPtr = argPtrs[0] ?? 0;
            const a = argNums[1] ?? 0;
            const b = argNums[2] ?? 0;
            let re = 0;
            let im = 0;
            switch (callName) {
              case "__ms_cexp": {
                const e = Math.exp(a);
                re = e * Math.cos(b);
                im = e * Math.sin(b);
                break;
              }
              case "__ms_clog": {
                re = Math.log(Math.hypot(a, b));
                im = Math.atan2(b, a);
                break;
              }
              case "__ms_csin": {
                re = Math.sin(a) * Math.cosh(b);
                im = Math.cos(a) * Math.sinh(b);
                break;
              }
              case "__ms_ccos": {
                re = Math.cos(a) * Math.cosh(b);
                im = -Math.sin(a) * Math.sinh(b);
                break;
              }
              case "__ms_ctan": {
                const sr = Math.sin(a) * Math.cosh(b);
                const si = Math.cos(a) * Math.sinh(b);
                const cr = Math.cos(a) * Math.cosh(b);
                const ci = -Math.sin(a) * Math.sinh(b);
                const denom = cr * cr + ci * ci;
                re = (sr * cr + si * ci) / denom;
                im = (si * cr - sr * ci) / denom;
                break;
              }
              case "__ms_csqrt": {
                const r = Math.hypot(a, b);
                if (r === 0) {
                  re = 0;
                  im = 0;
                } else if (a >= 0) {
                  const t = Math.sqrt(0.5 * (r + a));
                  re = t;
                  im = b / (2 * t);
                } else {
                  const t = Math.sqrt(0.5 * (r - a));
                  re = Math.abs(b) / (2 * t);
                  im = (b >= 0 ? 1 : -1) * t;
                }
                break;
              }
              case "__ms_cpow": {
                const c = argNums[3] ?? 0;
                const d = argNums[4] ?? 0;
                if (a === 0 && b === 0) {
                  re = c === 0 && d === 0 ? 1 : 0;
                  im = 0;
                } else {
                  const lr = Math.log(Math.hypot(a, b));
                  const li = Math.atan2(b, a);
                  const pr = lr * c - li * d;
                  const pi = lr * d + li * c;
                  const e = Math.exp(pr);
                  re = e * Math.cos(pi);
                  im = e * Math.sin(pi);
                }
                break;
              }
            }
            if (dstPtr >= VM_MEM.RODATA_BASE) {
              dv.setFloat64(dstPtr, re, true);
              dv.setFloat64(dstPtr + 8, im, true);
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
            return 0;
          }
          case "swprintf":
          case "wprintf": {
            const readWString = (ptr: number): string => {
              if (ptr < VM_MEM.RODATA_BASE) return "";
              const liveDv = memView();
              const cps: number[] = [];
              for (let k = 0; k < 65536; k++) {
                const cp = liveDv.getUint32(ptr + k * 4, true);
                if (cp === 0) break;
                cps.push(cp);
              }
              return String.fromCodePoint(...cps);
            };
            const isSw = callName === "swprintf";
            const destWcsPtr = isSw ? (argPtrs[0] ?? 0) : 0;
            const maxChars = isSw ? Math.max(0, Math.trunc(argNums[1] ?? 0)) : Number.POSITIVE_INFINITY;
            const fmtIdx = isSw ? 2 : 0;
            const rawFmt = readWString(argPtrs[fmtIdx] ?? 0);
            const specs = extractPrintfSpecs(rawFmt);
            const jsArgs: CSimValue[] = [0, rawFmt.replace(/%ls/g, "%s")];
            let argCursor = fmtIdx + 1;
            for (const sp of specs) {
              if (sp.hasStarWidth) jsArgs.push(argNums[argCursor++] ?? 0);
              if (sp.hasStarPrec) jsArgs.push(argNums[argCursor++] ?? 0);
              if (sp.isLongStr) {
                jsArgs.push(readWString(argPtrs[argCursor++] ?? 0));
              } else if (sp.isStr) {
                jsArgs.push(
                  argTags[argCursor] === VM_ARG_TAG.PTR
                    ? readCString(argPtrs[argCursor] ?? 0)
                    : (argNums[argCursor] ?? 0),
                );
                argCursor++;
              } else {
                jsArgs.push(argNums[argCursor++] ?? 0);
              }
            }
            let outText = "";
            stdlib.call("sprintf", jsArgs, {
              time: simCtx.time,
              dt: simCtx.dt,
              rawArgNames: ["__wout"],
              writeVar: (_n, val) => {
                outText = String(val);
              },
            });
            if (isSw) {
              const cps = Array.from(outText).map((ch) => ch.codePointAt(0) ?? 0);
              if (destWcsPtr < VM_MEM.RODATA_BASE || maxChars === 0 || cps.length >= maxChars) {
                if (destWcsPtr >= VM_MEM.RODATA_BASE && maxChars > 0) {
                  const writeN = Math.min(cps.length, maxChars - 1);
                  for (let k = 0; k < writeN; k++) dv.setUint32(destWcsPtr + k * 4, cps[k]!, true);
                  dv.setUint32(destWcsPtr + writeN * 4, 0, true);
                }
                dv.setBigInt64(VM_MEM.HOST_RET_ADDR, -1n, true);
              } else {
                for (let k = 0; k < cps.length; k++) dv.setUint32(destWcsPtr + k * 4, cps[k]!, true);
                dv.setUint32(destWcsPtr + cps.length * 4, 0, true);
                dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(cps.length), true);
              }
            } else {
              stdlib.stdout.push(outText);
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(Array.from(outText).length), true);
            }
            return 0;
          }
          case "mbrtoc16":
          case "mbrtoc32": {
            const pcPtr = argPtrs[0] ?? 0;
            const sPtr = argPtrs[1] ?? 0;
            const n = Math.max(0, Math.trunc(argNums[2] ?? 0));
            const is16 = callName === "mbrtoc16";
            if (sPtr === 0) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
              return 0;
            }
            if (n === 0 || sPtr < VM_MEM.RODATA_BASE) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(0xfffffffe >>> 0), true);
              return 0;
            }
            const b0 = u8[sPtr] ?? 0;
            if (b0 === 0) {
              if (pcPtr >= VM_MEM.RODATA_BASE) {
                if (is16) dv.setUint16(pcPtr, 0, true);
                else dv.setUint32(pcPtr, 0, true);
              }
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 0n, true);
              return 0;
            }
            let expected = 1;
            if ((b0 & 0xe0) === 0xc0) expected = 2;
            else if ((b0 & 0xf0) === 0xe0) expected = 3;
            else if ((b0 & 0xf8) === 0xf0) expected = 4;
            if (n < expected) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(0xfffffffe >>> 0), true);
              return 0;
            }
            const decoded = utf8Decoder.decode(u8.subarray(sPtr, sPtr + expected));
            const cp = decoded.codePointAt(0) ?? 0xfffd;
            if (pcPtr >= VM_MEM.RODATA_BASE) {
              if (is16) dv.setUint16(pcPtr, cp & 0xffff, true);
              else dv.setUint32(pcPtr, cp >>> 0, true);
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(expected), true);
            return 0;
          }
          case "c16rtomb":
          case "c32rtomb": {
            const sPtr = argPtrs[0] ?? 0;
            const codeUnit = Math.trunc(argNums[1] ?? 0) >>> 0;
            if (sPtr === 0) {
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 1n, true);
              return 0;
            }
            if (codeUnit === 0) {
              if (sPtr >= VM_MEM.RODATA_BASE) u8[sPtr] = 0;
              dv.setBigInt64(VM_MEM.HOST_RET_ADDR, 1n, true);
              return 0;
            }
            const encoded = utf8Encoder.encode(String.fromCodePoint(codeUnit));
            if (sPtr >= VM_MEM.RODATA_BASE && encoded.length > 0) {
              u8.set(encoded, sPtr);
            }
            dv.setBigInt64(VM_MEM.HOST_RET_ADDR, BigInt(encoded.length), true);
            return 0;
          }
          default: {
            const jsArgs: CSimValue[] = [];
            for (let i = 0; i < argCount; i++) {
              jsArgs.push(argNums[i]!);
            }
            const res = stdlib.call(callName, jsArgs, simCtx);
            storeHostReturnTyped(callName, res, argTags);
            return stdlib.exited ? 1 : 0;
          }
        }
      },
    },
  };

  const vmModule = getVmModule();
  const instance = new WebAssembly.Instance(vmModule, hostImports);
  exports = instance.exports as unknown as CVmExports;

  const loadStaticImage = () => {
    const dv = memView();
    const u8 = memBytes();

    // Load function table
    for (let i = 0; i < program.functions.length && i < VM_MEM.FUNC_TABLE_MAX; i++) {
      const fn = program.functions[i]!;
      const addr = VM_MEM.FUNC_TABLE_BASE + i * VM_MEM.FUNC_TABLE_STRIDE;
      dv.setInt32(addr, fn.entryPc, true);
      dv.setInt32(addr + 4, fn.frameSize, true);
      dv.setInt32(addr + 8, fn.stackParamCount ?? fn.params.length, true);
      dv.setInt32(addr + 12, 0, true);
    }

    // Load f64 & i64 constant pools
    for (let i = 0; i < program.f64Pool.length && i < VM_MEM.F64_POOL_MAX; i++) {
      dv.setFloat64(VM_MEM.F64_POOL_BASE + i * 8, program.f64Pool[i]!, true);
    }
    for (let i = 0; i < program.i64Pool.length && i < VM_MEM.I64_POOL_MAX; i++) {
      dv.setBigInt64(VM_MEM.I64_POOL_BASE + i * 8, program.i64Pool[i]!, true);
    }

    // Load bytecode
    for (let i = 0; i < program.insns.length; i++) {
      dv.setInt32(VM_MEM.CODE_BASE + i * 4, program.insns[i]!, true);
    }

    // Clear and populate .rodata & .data
    u8.fill(0, VM_MEM.RODATA_BASE, VM_MEM.RODATA_BASE + Math.min(VM_MEM.RODATA_MAX, program.rodata.length + 64));
    u8.set(program.rodata, VM_MEM.RODATA_BASE);

    u8.fill(0, VM_MEM.DATA_BASE, VM_MEM.DATA_BASE + VM_MEM.DATA_MAX);
    if (program.dataInit.length > 0) {
      u8.set(program.dataInit, VM_MEM.DATA_BASE);
    }

    strtokState = { str: "", pos: 0, scratchPtr: 0 };
    atexitHandlers = [];
    signalHandlers.clear();
    tmStaticPtr = 0;
    localeStaticPtr = 0;
    fdTable.clear();
    nextFd = 3;
    dirTable.clear();
    nextDirId = 1;
    direntStaticPtr = 0;
    regexTable.clear();
    nextRegexId = 1;
    exports.vm_reset(VM_MEM.HEAP_BASE, VM_MEM.HEAP_END, VM_MEM.STACK_TOP);
  };

  loadStaticImage();

  return function step(ctx: CExecutionContext): void {
    const stdlib = ctx.stdlib ?? defaultStdlib;
    if (stdlib.exited) return;

    const staticStore = ctx.staticState ?? defaultStaticState;
    const isNewExternalMap = Boolean(ctx.staticState && !initializedStaticMaps.has(ctx.staticState));
    if (isNewExternalMap || staticStore !== lastStaticStore) {
      loadStaticImage();
      if (ctx.staticState) initializedStaticMaps.add(ctx.staticState);
    } else if (!ctx.staticState) {
      initializedStaticMaps.add(defaultStaticState);
    }
    lastStaticStore = staticStore;

    activeCtx = ctx;
    activeStdlib = stdlib;
    exports.vm_set_debug(ctx.onStatementSync ? 1 : 0);

    const dv = memView();
    const readInput = (portName: string): number => {
      const fn = ctx.inputs ?? ctx.getInput;
      return fn ? fn(portName) : 0;
    };

    // Sync static variables provided externally into linear memory
    if (ctx.staticState) {
      for (const g of program.globals) {
        if (g.name.startsWith("__param__")) continue;
        if (staticStore.has(g.name)) {
          const val = staticStore.get(g.name);
          if (typeof val === "number" || typeof val === "boolean") {
            writeTypedScalar(dv, VM_MEM.DATA_BASE + g.offset, g.type, Number(val));
            if (g.initGuardOffset !== undefined) {
              dv.setUint8(VM_MEM.DATA_BASE + g.initGuardOffset, 1);
            }
          }
        }
      }
    }

    // Seed entry function parameter transfer cells in .data
    if (program.entryFuncName) {
      for (const [pName, pSym] of program.entryParamGlobals.entries()) {
        if (pSym.isPointerParam && pSym.pointerTargetOffset !== undefined && pSym.pointeeType) {
          dv.setUint32(VM_MEM.DATA_BASE + pSym.offset, VM_MEM.DATA_BASE + pSym.pointerTargetOffset, true);
          const initTargetVal = ctx.locals?.[pName] ?? readInput(pName);
          if (typeof initTargetVal === "number" || typeof initTargetVal === "boolean") {
            writeTypedScalar(dv, VM_MEM.DATA_BASE + pSym.pointerTargetOffset, pSym.pointeeType, Number(initTargetVal));
          }
        } else {
          const val = ctx.locals?.[pName] ?? readInput(pName);
          if (typeof val === "number" || typeof val === "boolean") {
            writeTypedScalar(dv, VM_MEM.DATA_BASE + pSym.offset, pSym.type, Number(val));
          }
        }
      }
    }

    const trap = exports.vm_exec(program.entryPc, program.entryFrameSize, 5000000);
    if (trap !== VM_TRAP.NONE && trap !== VM_TRAP.HOST_EXIT) {
      throw new Error(`WebAssembly C VM trap (code ${trap})`);
    }

    const savedRetF64 = exports.vm_get_return_f64();
    const savedRetI64 = exports.vm_get_return_i64();

    if (trap === VM_TRAP.HOST_EXIT || (program.entryFuncName?.toLowerCase() === "main" && atexitHandlers.length > 0)) {
      runAtexitHandlers();
    }
    const liveDv = memView();

    // Read pointer-parameter target values back into ctx.locals
    for (const [pName, pSym] of program.entryParamGlobals.entries()) {
      if (pSym.isPointerParam && pSym.pointerTargetOffset !== undefined && pSym.pointeeType && ctx.locals) {
        const val = readTypedScalar(liveDv, VM_MEM.DATA_BASE + pSym.pointerTargetOffset, pSym.pointeeType);
        if (val !== undefined) {
          ctx.locals[pName] = val;
        }
      }
    }

    // Sync persistent static/global variables back into ctx.locals and staticStore
    for (const g of program.globals) {
      if (g.name.startsWith("__param__")) continue;
      const val = readTypedScalar(liveDv, VM_MEM.DATA_BASE + g.offset, g.type);
      if (val !== undefined) {
        if (ctx.locals) ctx.locals[g.name] = val;
        if (g.isStatic) staticStore.set(g.name, val);
      }
    }

    // For top-level script segments, also sync local scalars from the final frame
    if (!program.entryFuncName && ctx.locals) {
      const topFn = program.funcByName.get("__top_step");
      const fp = exports.vm_get_fp();
      if (topFn) {
        for (const loc of topFn.locals) {
          const val = readTypedScalar(liveDv, fp + loc.offset, loc.type);
          if (val !== undefined) ctx.locals[loc.name] = val;
        }
      }
    }

    // Propagate entry function return value
    if (program.entryFuncName) {
      const entryFn = program.funcByName.get(program.entryFuncName);
      if (
        entryFn &&
        !(entryFn.returnType.kind === "prim" && entryFn.returnType.prim === "void") &&
        entryFn.returnType.kind !== "struct"
      ) {
        const rt = entryFn.returnType;
        const retVal =
          rt.kind === "prim" && (rt.prim === "f64" || rt.prim === "f32")
            ? savedRetF64
            : rt.kind === "ptr"
              ? Number(BigInt.asUintN(32, savedRetI64))
              : rt.kind === "prim" && (rt.prim === "u32" || rt.prim === "u64" || rt.prim === "u16" || rt.prim === "u8")
                ? Number(BigInt.asUintN(64, savedRetI64))
                : Number(savedRetI64);
        if (ctx.locals) ctx.locals[entryFn.name] = retVal;
        ctx.setOutput(entryFn.name, retVal);
      }
    }

    activeCtx = null;
  };
}
