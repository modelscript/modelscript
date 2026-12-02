// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WebAssembly Linear-Memory C11 Virtual Machine Kernel.
 *
 * Executes typed C11 linear-memory bytecode directly inside WASM linear memory
 * with real byte-addressable stack frames, heap allocation (`malloc`/`free`),
 * `.rodata`/`.data`/`.bss` segments, struct/union aliasing, 64-bit integer arithmetic,
 * re-entrant function pointer callbacks (`qsort`/`bsearch`), and host stdlib syscalls.
 */

// ── Host Imports ────────────────────────────────────────────────────────────

@external("env", "host_read_port")
declare function host_read_port(portId: i32): f64;

@external("env", "host_write_port")
declare function host_write_port(portId: i32, val: f64): void;

@external("env", "host_read_special")
declare function host_read_special(kind: i32): f64;

@external("env", "host_read_state_real")
declare function host_read_state_real(idx: i32): f64;

@external("env", "host_write_state_real")
declare function host_write_state_real(idx: i32, val: f64): void;

@external("env", "host_read_state_int")
declare function host_read_state_int(idx: i32): i32;

@external("env", "host_write_state_int")
declare function host_write_state_int(idx: i32, val: i32): void;

@external("env", "host_on_stmt")
declare function host_on_stmt(line: i32): void;

@external("env", "host_stdlib_call")
declare function host_stdlib_call(callId: i32, argCount: i32): i32;

// ── Memory Layout Constants (must match src/codegen/vm-opcodes.ts) ─────────

const NULL_GUARD_END: u32 = 0x010000;
const FUNC_TABLE_BASE: u32 = 0x010000;
const FUNC_TABLE_MAX: i32 = 256;

const F64_POOL_BASE: u32 = 0x011000;
const I64_POOL_BASE: u32 = 0x013000;

const HOST_ARGS_BASE: u32 = 0x015000;
const HOST_RET_ADDR: u32 = 0x015200;

const OP_STACK_BASE: u32 = 0x016000;
const OP_STACK_MAX: i32 = 3072;
const CALL_STACK_BASE: u32 = 0x01c000;
const CALL_STACK_MAX: i32 = 512;
const CALL_FRAME_STRIDE: u32 = 24;

const CODE_BASE: u32 = 0x020000;
const CODE_MAX_INSNS: i32 = 32768;

const RODATA_BASE: u32 = 0x060000;
const DATA_BASE: u32 = 0x070000;

const DEFAULT_STACK_LIMIT: u32 = 0x090000;
const DEFAULT_STACK_TOP: u32 = 0x11fff0;
const DEFAULT_HEAP_BASE: u32 = 0x120000;
const DEFAULT_HEAP_END: u32 = 0x200000;

// ── Trap Codes ──────────────────────────────────────────────────────────────

const TRAP_NONE: i32 = 0;
const TRAP_NULL_DEREF: i32 = 1;
const TRAP_STACK_OVERFLOW: i32 = 2;
const TRAP_OP_STACK_UNDERFLOW: i32 = 3;
const TRAP_CALL_DEPTH: i32 = 4;
const TRAP_BAD_OPCODE: i32 = 5;
const TRAP_STEP_LIMIT: i32 = 6;
const TRAP_DIV_ZERO: i32 = 7;
const TRAP_HOST_EXIT: i32 = 8;
const TRAP_BAD_FUNC: i32 = 9;

// ── Opcodes (must match src/codegen/vm-opcodes.ts) ──────────────────────────

const OP_NOP: i32 = 0;
const OP_HALT: i32 = 1;

const OP_PUSH_I32: i32 = 2;
const OP_PUSH_I64_POOL: i32 = 3;
const OP_PUSH_F64_POOL: i32 = 4;
const OP_DUP: i32 = 5;
const OP_DROP: i32 = 6;
const OP_SWAP: i32 = 7;

const OP_LOCAL_ADDR: i32 = 8;
const OP_GLOBAL_ADDR: i32 = 9;
const OP_RODATA_ADDR: i32 = 10;

const OP_LOAD_I8: i32 = 11;
const OP_LOAD_U8: i32 = 12;
const OP_LOAD_I16: i32 = 13;
const OP_LOAD_U16: i32 = 14;
const OP_LOAD_I32: i32 = 15;
const OP_LOAD_U32: i32 = 16;
const OP_LOAD_I64: i32 = 17;
const OP_LOAD_F32: i32 = 18;
const OP_LOAD_F64: i32 = 19;
const OP_STORE_I8: i32 = 20;
const OP_STORE_I16: i32 = 21;
const OP_STORE_I32: i32 = 22;
const OP_STORE_I64: i32 = 23;
const OP_STORE_F32: i32 = 24;
const OP_STORE_F64: i32 = 25;
const OP_MEMCPY_IMM: i32 = 26;

const OP_I32_ADD: i32 = 30;
const OP_I32_SUB: i32 = 31;
const OP_I32_MUL: i32 = 32;
const OP_I32_DIV_S: i32 = 33;
const OP_I32_DIV_U: i32 = 34;
const OP_I32_REM_S: i32 = 35;
const OP_I32_REM_U: i32 = 36;
const OP_I32_AND: i32 = 37;
const OP_I32_OR: i32 = 38;
const OP_I32_XOR: i32 = 39;
const OP_I32_SHL: i32 = 40;
const OP_I32_SHR_S: i32 = 41;
const OP_I32_SHR_U: i32 = 42;
const OP_I32_NEG: i32 = 43;
const OP_I32_NOT: i32 = 44;
const OP_I32_EQ: i32 = 45;
const OP_I32_NE: i32 = 46;
const OP_I32_LT_S: i32 = 47;
const OP_I32_LT_U: i32 = 48;
const OP_I32_LE_S: i32 = 49;
const OP_I32_LE_U: i32 = 50;
const OP_I32_GT_S: i32 = 51;
const OP_I32_GT_U: i32 = 52;
const OP_I32_GE_S: i32 = 53;
const OP_I32_GE_U: i32 = 54;

const OP_I64_ADD: i32 = 60;
const OP_I64_SUB: i32 = 61;
const OP_I64_MUL: i32 = 62;
const OP_I64_DIV_S: i32 = 63;
const OP_I64_DIV_U: i32 = 64;
const OP_I64_REM_S: i32 = 65;
const OP_I64_REM_U: i32 = 66;
const OP_I64_AND: i32 = 67;
const OP_I64_OR: i32 = 68;
const OP_I64_XOR: i32 = 69;
const OP_I64_SHL: i32 = 70;
const OP_I64_SHR_S: i32 = 71;
const OP_I64_SHR_U: i32 = 72;
const OP_I64_NEG: i32 = 73;
const OP_I64_NOT: i32 = 74;
const OP_I64_EQ: i32 = 75;
const OP_I64_NE: i32 = 76;
const OP_I64_LT_S: i32 = 77;
const OP_I64_LT_U: i32 = 78;
const OP_I64_LE_S: i32 = 79;
const OP_I64_LE_U: i32 = 80;
const OP_I64_GT_S: i32 = 81;
const OP_I64_GT_U: i32 = 82;
const OP_I64_GE_S: i32 = 83;
const OP_I64_GE_U: i32 = 84;

const OP_F64_ADD: i32 = 90;
const OP_F64_SUB: i32 = 91;
const OP_F64_MUL: i32 = 92;
const OP_F64_DIV: i32 = 93;
const OP_F64_NEG: i32 = 94;
const OP_F64_EQ: i32 = 95;
const OP_F64_NE: i32 = 96;
const OP_F64_LT: i32 = 97;
const OP_F64_LE: i32 = 98;
const OP_F64_GT: i32 = 99;
const OP_F64_GE: i32 = 100;

const OP_I32_TO_I8: i32 = 110;
const OP_I32_TO_U8: i32 = 111;
const OP_I32_TO_I16: i32 = 112;
const OP_I32_TO_U16: i32 = 113;
const OP_I32_TO_I64_S: i32 = 114;
const OP_I32_TO_I64_U: i32 = 115;
const OP_I64_TO_I32: i32 = 116;
const OP_I32_TO_F64_S: i32 = 117;
const OP_I32_TO_F64_U: i32 = 118;
const OP_I64_TO_F64_S: i32 = 119;
const OP_I64_TO_F64_U: i32 = 120;
const OP_F64_TO_I32_S: i32 = 121;
const OP_F64_TO_I32_U: i32 = 122;
const OP_F64_TO_I64_S: i32 = 123;
const OP_F64_TO_I64_U: i32 = 124;
const OP_F64_TO_F32: i32 = 125;
const OP_TO_BOOL: i32 = 126;
const OP_BOOL_NOT: i32 = 127;

const OP_JMP: i32 = 130;
const OP_JMP_IF_ZERO: i32 = 131;
const OP_JMP_IF_NOT_ZERO: i32 = 132;
const OP_CALL: i32 = 133;
const OP_CALL_INDIRECT: i32 = 134;
const OP_RET: i32 = 135;
const OP_RET_VOID: i32 = 136;
const OP_ALLOCA: i32 = 137;
const OP_CALL_VARARG: i32 = 138;
const OP_VA_START: i32 = 139;

const OP_BUILTIN_MALLOC: i32 = 140;
const OP_BUILTIN_CALLOC: i32 = 141;
const OP_BUILTIN_REALLOC: i32 = 142;
const OP_BUILTIN_FREE: i32 = 143;
const OP_BUILTIN_MEMCPY: i32 = 144;
const OP_BUILTIN_MEMMOVE: i32 = 145;
const OP_BUILTIN_MEMSET: i32 = 146;
const OP_BUILTIN_MEMCMP: i32 = 147;
const OP_BUILTIN_STRLEN: i32 = 148;
const OP_BUILTIN_STRCMP: i32 = 149;
const OP_BUILTIN_STRNCMP: i32 = 150;
const OP_BUILTIN_STRCPY: i32 = 151;
const OP_BUILTIN_STRNCPY: i32 = 152;
const OP_BUILTIN_STRCAT: i32 = 153;

const OP_READ_PORT: i32 = 160;
const OP_WRITE_PORT: i32 = 161;
const OP_READ_SPECIAL: i32 = 162;
const OP_READ_STATE_REAL: i32 = 163;
const OP_WRITE_STATE_REAL: i32 = 164;
const OP_READ_STATE_INT: i32 = 165;
const OP_WRITE_STATE_INT: i32 = 166;
const OP_ON_STMT: i32 = 167;
const OP_HOST_CALL_ARG: i32 = 168;
const OP_HOST_STDLIB_CALL: i32 = 169;
const OP_SETJMP: i32 = 170;
const OP_LONGJMP: i32 = 171;

// ── VM Registers & Heap State ───────────────────────────────────────────────

let gHeapBase: u32 = DEFAULT_HEAP_BASE;
let gHeapEnd: u32 = DEFAULT_HEAP_END;
let gHeapCursor: u32 = DEFAULT_HEAP_BASE;
let gStackLimit: u32 = DEFAULT_STACK_LIMIT;
let gStackTop: u32 = DEFAULT_STACK_TOP;

let gPc: i32 = 0;
let gFp: u32 = DEFAULT_STACK_TOP;
let gSp: u32 = DEFAULT_STACK_TOP;
let gOpSp: i32 = 0;
let gCallSp: i32 = 0;
let gVarArgPtr: u32 = 0;
let gTrapCode: i32 = TRAP_NONE;
let gDebugEnabled: i32 = 0;
let gLastReturnBits: i64 = 0;

// ── Inline Operand & Memory Helpers ─────────────────────────────────────────

@inline
function pushRaw(v: i64): void {
  store<i64>(OP_STACK_BASE + (<u32>gOpSp << 3), v);
  gOpSp++;
}

@inline
function popRaw(): i64 {
  gOpSp--;
  return load<i64>(OP_STACK_BASE + (<u32>gOpSp << 3));
}

@inline
function pushF64(v: f64): void {
  pushRaw(reinterpret<i64>(v));
}

@inline
function popF64(): f64 {
  return reinterpret<f64>(popRaw());
}

@inline
function align16(n: u32): u32 {
  return (n + 15) & ~15;
}

@inline
function align8(n: u32): u32 {
  return (n + 7) & ~7;
}

@inline
function validAddr(addr: u32): bool {
  return addr >= RODATA_BASE;
}

// ── Linear-Memory Heap Allocator (`malloc` / `calloc` / `realloc` / `free`) ─

export function vm_alloc(reqBytes: u32): u32 {
  let size: u32 = reqBytes < 8 ? 8 : align8(reqBytes);
  let cur: u32 = gHeapBase;

  while (cur + 8 <= gHeapCursor) {
    let blockSize: u32 = load<u32>(cur);
    let flags: u32 = load<u32>(cur + 4);
    if (flags == 0) {
      // Coalesce adjacent free blocks
      let next: u32 = cur + 8 + blockSize;
      while (next + 8 <= gHeapCursor && load<u32>(next + 4) == 0) {
        let nextSize: u32 = load<u32>(next);
        blockSize = blockSize + 8 + nextSize;
        store<u32>(cur, blockSize);
        next = cur + 8 + blockSize;
      }
      if (blockSize >= size) {
        if (blockSize >= size + 16) {
          let rem: u32 = blockSize - size - 8;
          store<u32>(cur, size);
          store<u32>(cur + 4, 1);
          let splitAddr: u32 = cur + 8 + size;
          store<u32>(splitAddr, rem);
          store<u32>(splitAddr + 4, 0);
        } else {
          store<u32>(cur + 4, 1);
        }
        return cur + 8;
      }
    }
    cur = cur + 8 + blockSize;
  }

  if (gHeapCursor + 8 + size > gHeapEnd) {
    let needed: u32 = gHeapCursor + 8 + size;
    let extraBytes: u32 = needed - gHeapEnd;
    let pages: i32 = <i32>((extraBytes + 65535) >>> 16);
    if (pages < 1) pages = 1;
    let prevPages: i32 = memory.grow(pages);
    if (prevPages < 0) {
      return 0;
    }
    gHeapEnd = <u32>((prevPages + pages) << 16);
  }

  let ptr: u32 = gHeapCursor + 8;
  store<u32>(gHeapCursor, size);
  store<u32>(gHeapCursor + 4, 1);
  gHeapCursor = gHeapCursor + 8 + size;
  return ptr;
}

export function vm_free(ptr: u32): void {
  if (ptr < gHeapBase + 8 || ptr >= gHeapCursor) return;
  let hdr: u32 = ptr - 8;
  store<u32>(hdr + 4, 0);
}

function vm_realloc(ptr: u32, newSize: u32): u32 {
  if (ptr == 0) return vm_alloc(newSize);
  if (newSize == 0) {
    vm_free(ptr);
    return 0;
  }
  if (ptr < gHeapBase + 8 || ptr >= gHeapCursor) return 0;
  let hdr: u32 = ptr - 8;
  let oldSize: u32 = load<u32>(hdr);
  if (oldSize >= newSize) return ptr;

  let nextPtr: u32 = vm_alloc(newSize);
  if (nextPtr == 0) return 0;
  let copyBytes: u32 = oldSize < newSize ? oldSize : newSize;
  memory.copy(nextPtr, ptr, copyBytes);
  vm_free(ptr);
  return nextPtr;
}

// ── In-WASM String Intrinsics ───────────────────────────────────────────────

@inline
function c_strlen(addr: u32): u32 {
  if (addr < NULL_GUARD_END) return 0;
  let p: u32 = addr;
  while (load<u8>(p) != 0) {
    p++;
  }
  return p - addr;
}

@inline
function c_strcmp(a: u32, b: u32, maxLen: u32, hasLimit: bool): i32 {
  if (hasLimit && maxLen == 0) return 0;
  if (a < NULL_GUARD_END || b < NULL_GUARD_END) {
    if (a == b) return 0;
    return a < b ? -1 : 1;
  }
  let i: u32 = 0;
  while (!hasLimit || i < maxLen) {
    let ca: u8 = load<u8>(a + i);
    let cb: u8 = load<u8>(b + i);
    if (ca != cb) return <i32>ca - <i32>cb;
    if (ca == 0) return 0;
    i++;
  }
  return 0;
}

// ── Lifecycle & Query Exports ───────────────────────────────────────────────

export function vm_reset(heapBase: u32, heapEnd: u32, stackTop: u32): void {
  gHeapBase = heapBase > 0 ? heapBase : DEFAULT_HEAP_BASE;
  let actualMemEnd: u32 = <u32>(memory.size() << 16);
  gHeapEnd = heapEnd > gHeapBase ? heapEnd : DEFAULT_HEAP_END;
  if (actualMemEnd > gHeapEnd) gHeapEnd = actualMemEnd;
  gHeapCursor = gHeapBase;
  gStackLimit = DEFAULT_STACK_LIMIT;
  gStackTop = stackTop > gStackLimit ? stackTop : DEFAULT_STACK_TOP;
  gFp = gStackTop;
  gSp = gStackTop;
  gOpSp = 0;
  gCallSp = 0;
  gVarArgPtr = 0;
  gTrapCode = TRAP_NONE;
  gLastReturnBits = 0;
}

export function vm_reset_stack(): void {
  gFp = gStackTop;
  gSp = gStackTop;
  gOpSp = 0;
  gCallSp = 0;
  gVarArgPtr = 0;
  gTrapCode = TRAP_NONE;
  gLastReturnBits = 0;
}

export function vm_set_debug(enabled: i32): void {
  gDebugEnabled = enabled;
}

export function vm_get_return_f64(): f64 {
  return reinterpret<f64>(gLastReturnBits);
}

export function vm_get_return_i64(): i64 {
  return gLastReturnBits;
}

export function vm_get_trap_code(): i32 {
  return gTrapCode;
}

export function vm_get_fp(): u32 {
  return gFp;
}

// ── Call Frame Dispatch Helpers ─────────────────────────────────────────────

@inline
function enterFunction(funcIdx: i32, returnPc: i32, argCount: i32, savedCallerSp: u32 = gSp, nextVarArgPtr: u32 = gVarArgPtr): bool {
  if (funcIdx < 0 || funcIdx >= FUNC_TABLE_MAX) {
    gTrapCode = TRAP_BAD_FUNC;
    return false;
  }
  if (gCallSp >= CALL_STACK_MAX) {
    gTrapCode = TRAP_CALL_DEPTH;
    return false;
  }
  let entryAddr: u32 = FUNC_TABLE_BASE + (<u32>funcIdx << 4);
  let targetPc: i32 = load<i32>(entryAddr);
  let frameSize: i32 = load<i32>(entryAddr + 4);
  if (targetPc < 0 || targetPc >= CODE_MAX_INSNS) {
    gTrapCode = TRAP_BAD_FUNC;
    return false;
  }
  let alignedSize: u32 = align16(<u32>(frameSize > 0 ? frameSize : 16));
  if (gSp < gStackLimit + alignedSize) {
    gTrapCode = TRAP_STACK_OVERFLOW;
    return false;
  }

  let frameSlot: u32 = CALL_STACK_BASE + (<u32>gCallSp * CALL_FRAME_STRIDE);
  let baseOpSp: i32 = gOpSp >= argCount ? gOpSp - argCount : 0;
  store<i32>(frameSlot, returnPc);
  store<u32>(frameSlot + 4, gFp);
  store<u32>(frameSlot + 8, savedCallerSp);
  store<i32>(frameSlot + 12, baseOpSp);
  store<u32>(frameSlot + 16, gVarArgPtr);
  gCallSp++;

  gVarArgPtr = nextVarArgPtr;
  gSp = gSp - alignedSize;
  gFp = gSp;
  gPc = targetPc;
  return true;
}

// ── Core Bytecode Execution Loop ────────────────────────────────────────────

function vm_run_loop(stopCallDepth: i32, maxSteps: i32): i32 {
  let steps: i32 = 0;

  while (steps < maxSteps) {
    steps++;
    if (gPc < 0 || gPc >= CODE_MAX_INSNS) {
      gTrapCode = TRAP_BAD_OPCODE;
      return gTrapCode;
    }

    let insnAddr: u32 = CODE_BASE + (<u32>gPc << 3);
    let op: i32 = load<i32>(insnAddr);
    let imm: i32 = load<i32>(insnAddr + 4);
    gPc++;

    switch (op) {
      case OP_NOP:
        break;

      case OP_HALT:
        return TRAP_NONE;

      case OP_PUSH_I32:
        pushRaw(<i64>imm);
        break;

      case OP_PUSH_I64_POOL:
        pushRaw(load<i64>(I64_POOL_BASE + (<u32>imm << 3)));
        break;

      case OP_PUSH_F64_POOL:
        pushRaw(load<i64>(F64_POOL_BASE + (<u32>imm << 3)));
        break;

      case OP_DUP: {
        if (gOpSp < 1) {
          gTrapCode = TRAP_OP_STACK_UNDERFLOW;
          return gTrapCode;
        }
        let top: i64 = load<i64>(OP_STACK_BASE + (<u32>(gOpSp - 1) << 3));
        pushRaw(top);
        break;
      }

      case OP_DROP:
        if (gOpSp > 0) gOpSp--;
        break;

      case OP_SWAP: {
        if (gOpSp < 2) {
          gTrapCode = TRAP_OP_STACK_UNDERFLOW;
          return gTrapCode;
        }
        let pA: u32 = OP_STACK_BASE + (<u32>(gOpSp - 2) << 3);
        let pB: u32 = OP_STACK_BASE + (<u32>(gOpSp - 1) << 3);
        let a: i64 = load<i64>(pA);
        let b: i64 = load<i64>(pB);
        store<i64>(pA, b);
        store<i64>(pB, a);
        break;
      }

      case OP_LOCAL_ADDR:
        pushRaw(<i64>(gFp + <u32>imm));
        break;

      case OP_GLOBAL_ADDR:
        pushRaw(<i64>(DATA_BASE + <u32>imm));
        break;

      case OP_RODATA_ADDR:
        pushRaw(<i64>(RODATA_BASE + <u32>imm));
        break;

      case OP_LOAD_I8: {
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        pushRaw(<i64>load<i8>(addr));
        break;
      }

      case OP_LOAD_U8: {
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        pushRaw(<i64>load<u8>(addr));
        break;
      }

      case OP_LOAD_I16: {
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        pushRaw(<i64>load<i16>(addr));
        break;
      }

      case OP_LOAD_U16: {
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        pushRaw(<i64>load<u16>(addr));
        break;
      }

      case OP_LOAD_I32: {
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        pushRaw(<i64>load<i32>(addr));
        break;
      }

      case OP_LOAD_U32: {
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        pushRaw(<i64>load<u32>(addr));
        break;
      }

      case OP_LOAD_I64: {
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        pushRaw(load<i64>(addr));
        break;
      }

      case OP_LOAD_F32: {
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        pushF64(<f64>load<f32>(addr));
        break;
      }

      case OP_LOAD_F64: {
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        pushRaw(load<i64>(addr));
        break;
      }

      case OP_STORE_I8: {
        let val: i64 = popRaw();
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        store<u8>(addr, <u8>(<i32>val));
        break;
      }

      case OP_STORE_I16: {
        let val: i64 = popRaw();
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        store<u16>(addr, <u16>(<i32>val));
        break;
      }

      case OP_STORE_I32: {
        let val: i64 = popRaw();
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        store<i32>(addr, <i32>val);
        break;
      }

      case OP_STORE_I64: {
        let val: i64 = popRaw();
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        store<i64>(addr, val);
        break;
      }

      case OP_STORE_F32: {
        let val: f64 = popF64();
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        store<f32>(addr, <f32>val);
        break;
      }

      case OP_STORE_F64: {
        let valBits: i64 = popRaw();
        let addr: u32 = <u32>popRaw();
        if (!validAddr(addr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        store<i64>(addr, valBits);
        break;
      }

      case OP_MEMCPY_IMM: {
        let src: u32 = <u32>popRaw();
        let dst: u32 = <u32>popRaw();
        if (!validAddr(dst) || !validAddr(src)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        if (imm > 0) memory.copy(dst, src, <u32>imm);
        break;
      }

      // ── i32 ops ─────────────────────────────────────────────────────────────
      case OP_I32_ADD: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(<i64>(l + r));
        break;
      }
      case OP_I32_SUB: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(<i64>(l - r));
        break;
      }
      case OP_I32_MUL: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(<i64>(l * r));
        break;
      }
      case OP_I32_DIV_S: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        if (r == 0) {
          gTrapCode = TRAP_DIV_ZERO;
          return gTrapCode;
        }
        pushRaw(<i64>(l == -2147483648 && r == -1 ? l : l / r));
        break;
      }
      case OP_I32_DIV_U: {
        let r: u32 = <u32>popRaw();
        let l: u32 = <u32>popRaw();
        if (r == 0) {
          gTrapCode = TRAP_DIV_ZERO;
          return gTrapCode;
        }
        pushRaw(<i64>(l / r));
        break;
      }
      case OP_I32_REM_S: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        if (r == 0) {
          gTrapCode = TRAP_DIV_ZERO;
          return gTrapCode;
        }
        pushRaw(<i64>(l == -2147483648 && r == -1 ? 0 : l % r));
        break;
      }
      case OP_I32_REM_U: {
        let r: u32 = <u32>popRaw();
        let l: u32 = <u32>popRaw();
        if (r == 0) {
          gTrapCode = TRAP_DIV_ZERO;
          return gTrapCode;
        }
        pushRaw(<i64>(l % r));
        break;
      }
      case OP_I32_AND: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(<i64>(l & r));
        break;
      }
      case OP_I32_OR: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(<i64>(l | r));
        break;
      }
      case OP_I32_XOR: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(<i64>(l ^ r));
        break;
      }
      case OP_I32_SHL: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(<i64>(l << (r & 31)));
        break;
      }
      case OP_I32_SHR_S: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(<i64>(l >> (r & 31)));
        break;
      }
      case OP_I32_SHR_U: {
        let r: u32 = <u32>popRaw();
        let l: u32 = <u32>popRaw();
        pushRaw(<i64>(l >>> (r & 31)));
        break;
      }
      case OP_I32_NEG: {
        pushRaw(<i64>(-(<i32>popRaw())));
        break;
      }
      case OP_I32_NOT: {
        pushRaw(<i64>(~(<i32>popRaw())));
        break;
      }
      case OP_I32_EQ: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(l == r ? 1 : 0);
        break;
      }
      case OP_I32_NE: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(l != r ? 1 : 0);
        break;
      }
      case OP_I32_LT_S: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(l < r ? 1 : 0);
        break;
      }
      case OP_I32_LT_U: {
        let r: u32 = <u32>popRaw();
        let l: u32 = <u32>popRaw();
        pushRaw(l < r ? 1 : 0);
        break;
      }
      case OP_I32_LE_S: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(l <= r ? 1 : 0);
        break;
      }
      case OP_I32_LE_U: {
        let r: u32 = <u32>popRaw();
        let l: u32 = <u32>popRaw();
        pushRaw(l <= r ? 1 : 0);
        break;
      }
      case OP_I32_GT_S: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(l > r ? 1 : 0);
        break;
      }
      case OP_I32_GT_U: {
        let r: u32 = <u32>popRaw();
        let l: u32 = <u32>popRaw();
        pushRaw(l > r ? 1 : 0);
        break;
      }
      case OP_I32_GE_S: {
        let r: i32 = <i32>popRaw();
        let l: i32 = <i32>popRaw();
        pushRaw(l >= r ? 1 : 0);
        break;
      }
      case OP_I32_GE_U: {
        let r: u32 = <u32>popRaw();
        let l: u32 = <u32>popRaw();
        pushRaw(l >= r ? 1 : 0);
        break;
      }

      // ── i64 ops ─────────────────────────────────────────────────────────────
      case OP_I64_ADD: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l + r);
        break;
      }
      case OP_I64_SUB: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l - r);
        break;
      }
      case OP_I64_MUL: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l * r);
        break;
      }
      case OP_I64_DIV_S: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        if (r == 0) {
          gTrapCode = TRAP_DIV_ZERO;
          return gTrapCode;
        }
        pushRaw(l == i64.MIN_VALUE && r == -1 ? l : l / r);
        break;
      }
      case OP_I64_DIV_U: {
        let r: u64 = <u64>popRaw();
        let l: u64 = <u64>popRaw();
        if (r == 0) {
          gTrapCode = TRAP_DIV_ZERO;
          return gTrapCode;
        }
        pushRaw(<i64>(l / r));
        break;
      }
      case OP_I64_REM_S: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        if (r == 0) {
          gTrapCode = TRAP_DIV_ZERO;
          return gTrapCode;
        }
        pushRaw(l == i64.MIN_VALUE && r == -1 ? 0 : l % r);
        break;
      }
      case OP_I64_REM_U: {
        let r: u64 = <u64>popRaw();
        let l: u64 = <u64>popRaw();
        if (r == 0) {
          gTrapCode = TRAP_DIV_ZERO;
          return gTrapCode;
        }
        pushRaw(<i64>(l % r));
        break;
      }
      case OP_I64_AND: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l & r);
        break;
      }
      case OP_I64_OR: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l | r);
        break;
      }
      case OP_I64_XOR: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l ^ r);
        break;
      }
      case OP_I64_SHL: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l << (r & 63));
        break;
      }
      case OP_I64_SHR_S: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l >> (r & 63));
        break;
      }
      case OP_I64_SHR_U: {
        let r: u64 = <u64>popRaw();
        let l: u64 = <u64>popRaw();
        pushRaw(<i64>(l >>> (r & 63)));
        break;
      }
      case OP_I64_NEG:
        pushRaw(-popRaw());
        break;
      case OP_I64_NOT:
        pushRaw(~popRaw());
        break;
      case OP_I64_EQ: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l == r ? 1 : 0);
        break;
      }
      case OP_I64_NE: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l != r ? 1 : 0);
        break;
      }
      case OP_I64_LT_S: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l < r ? 1 : 0);
        break;
      }
      case OP_I64_LT_U: {
        let r: u64 = <u64>popRaw();
        let l: u64 = <u64>popRaw();
        pushRaw(l < r ? 1 : 0);
        break;
      }
      case OP_I64_LE_S: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l <= r ? 1 : 0);
        break;
      }
      case OP_I64_LE_U: {
        let r: u64 = <u64>popRaw();
        let l: u64 = <u64>popRaw();
        pushRaw(l <= r ? 1 : 0);
        break;
      }
      case OP_I64_GT_S: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l > r ? 1 : 0);
        break;
      }
      case OP_I64_GT_U: {
        let r: u64 = <u64>popRaw();
        let l: u64 = <u64>popRaw();
        pushRaw(l > r ? 1 : 0);
        break;
      }
      case OP_I64_GE_S: {
        let r: i64 = popRaw();
        let l: i64 = popRaw();
        pushRaw(l >= r ? 1 : 0);
        break;
      }
      case OP_I64_GE_U: {
        let r: u64 = <u64>popRaw();
        let l: u64 = <u64>popRaw();
        pushRaw(l >= r ? 1 : 0);
        break;
      }

      // ── f64 ops ─────────────────────────────────────────────────────────────
      case OP_F64_ADD: {
        let r: f64 = popF64();
        let l: f64 = popF64();
        pushF64(l + r);
        break;
      }
      case OP_F64_SUB: {
        let r: f64 = popF64();
        let l: f64 = popF64();
        pushF64(l - r);
        break;
      }
      case OP_F64_MUL: {
        let r: f64 = popF64();
        let l: f64 = popF64();
        pushF64(l * r);
        break;
      }
      case OP_F64_DIV: {
        let r: f64 = popF64();
        let l: f64 = popF64();
        pushF64(l / r);
        break;
      }
      case OP_F64_NEG:
        pushF64(-popF64());
        break;
      case OP_F64_EQ: {
        let r: f64 = popF64();
        let l: f64 = popF64();
        pushRaw(l == r ? 1 : 0);
        break;
      }
      case OP_F64_NE: {
        let r: f64 = popF64();
        let l: f64 = popF64();
        pushRaw(l != r ? 1 : 0);
        break;
      }
      case OP_F64_LT: {
        let r: f64 = popF64();
        let l: f64 = popF64();
        pushRaw(l < r ? 1 : 0);
        break;
      }
      case OP_F64_LE: {
        let r: f64 = popF64();
        let l: f64 = popF64();
        pushRaw(l <= r ? 1 : 0);
        break;
      }
      case OP_F64_GT: {
        let r: f64 = popF64();
        let l: f64 = popF64();
        pushRaw(l > r ? 1 : 0);
        break;
      }
      case OP_F64_GE: {
        let r: f64 = popF64();
        let l: f64 = popF64();
        pushRaw(l >= r ? 1 : 0);
        break;
      }

      // ── Conversions ─────────────────────────────────────────────────────────
      case OP_I32_TO_I8:
        pushRaw(<i64>(<i8>(<i32>popRaw())));
        break;
      case OP_I32_TO_U8:
        pushRaw(<i64>(<u8>(<i32>popRaw())));
        break;
      case OP_I32_TO_I16:
        pushRaw(<i64>(<i16>(<i32>popRaw())));
        break;
      case OP_I32_TO_U16:
        pushRaw(<i64>(<u16>(<i32>popRaw())));
        break;
      case OP_I32_TO_I64_S:
        pushRaw(<i64>(<i32>popRaw()));
        break;
      case OP_I32_TO_I64_U:
        pushRaw(<i64>(<u32>popRaw()));
        break;
      case OP_I64_TO_I32:
        pushRaw(<i64>(<i32>popRaw()));
        break;
      case OP_I32_TO_F64_S:
        pushF64(<f64>(<i32>popRaw()));
        break;
      case OP_I32_TO_F64_U:
        pushF64(<f64>(<u32>popRaw()));
        break;
      case OP_I64_TO_F64_S:
        pushF64(<f64>popRaw());
        break;
      case OP_I64_TO_F64_U:
        pushF64(<f64>(<u64>popRaw()));
        break;
      case OP_F64_TO_I32_S:
        pushRaw(<i64>(<i32>popF64()));
        break;
      case OP_F64_TO_I32_U:
        pushRaw(<i64>(<u32>popF64()));
        break;
      case OP_F64_TO_I64_S:
        pushRaw(<i64>popF64());
        break;
      case OP_F64_TO_I64_U:
        pushRaw(<i64>(<u64>popF64()));
        break;
      case OP_F64_TO_F32:
        pushF64(<f64>(<f32>popF64()));
        break;
      case OP_TO_BOOL:
        pushRaw(popRaw() != 0 ? 1 : 0);
        break;
      case OP_BOOL_NOT:
        pushRaw(popRaw() == 0 ? 1 : 0);
        break;

      // ── Control Flow ────────────────────────────────────────────────────────
      case OP_JMP:
        gPc = imm;
        break;

      case OP_JMP_IF_ZERO:
        if (popRaw() == 0) gPc = imm;
        break;

      case OP_JMP_IF_NOT_ZERO:
        if (popRaw() != 0) gPc = imm;
        break;

      case OP_CALL: {
        let entryAddr: u32 = FUNC_TABLE_BASE + (<u32>imm << 4);
        let paramCount: i32 = load<i32>(entryAddr + 8);
        if (!enterFunction(imm, gPc, paramCount, gSp, gVarArgPtr)) return gTrapCode;
        break;
      }

      case OP_CALL_INDIRECT: {
        let fnPtr: u32 = <u32>popRaw();
        let funcIdx: i32 = -1;
        if (fnPtr >= FUNC_TABLE_BASE && fnPtr < FUNC_TABLE_BASE + (<u32>FUNC_TABLE_MAX << 4)) {
          funcIdx = <i32>((fnPtr - FUNC_TABLE_BASE) >> 4);
        } else if (<i32>fnPtr >= 0 && <i32>fnPtr < FUNC_TABLE_MAX) {
          funcIdx = <i32>fnPtr;
        }
        if (!enterFunction(funcIdx, gPc, imm, gSp, gVarArgPtr)) return gTrapCode;
        break;
      }

      case OP_CALL_VARARG: {
        let funcIdx: i32 = imm & 0xff;
        let totalArgs: i32 = (imm >> 8) & 0xff;
        if (funcIdx < 0 || funcIdx >= FUNC_TABLE_MAX) {
          gTrapCode = TRAP_BAD_FUNC;
          return gTrapCode;
        }
        let entryAddr: u32 = FUNC_TABLE_BASE + (<u32>funcIdx << 4);
        let fixedCount: i32 = load<i32>(entryAddr + 8);
        let extraCount: i32 = totalArgs > fixedCount ? totalArgs - fixedCount : 0;
        let savedSp: u32 = gSp;
        let nextVaPtr: u32 = 0;
        if (extraCount > 0) {
          let vaBytes: u32 = align16(<u32>extraCount << 3);
          if (gSp < gStackLimit + vaBytes) {
            gTrapCode = TRAP_STACK_OVERFLOW;
            return gTrapCode;
          }
          gSp = gSp - vaBytes;
          nextVaPtr = gSp;
          for (let vi: i32 = extraCount - 1; vi >= 0; vi--) {
            store<i64>(nextVaPtr + (<u32>vi << 3), popRaw());
          }
        }
        if (!enterFunction(funcIdx, gPc, fixedCount, savedSp, nextVaPtr)) return gTrapCode;
        break;
      }

      case OP_VA_START:
        pushRaw(<i64>gVarArgPtr);
        break;

      case OP_ALLOCA: {
        let reqBytes: u32 = <u32>popRaw();
        let alignedBytes: u32 = align16(reqBytes < 16 ? 16 : reqBytes);
        if (gSp < gStackLimit + alignedBytes) {
          gTrapCode = TRAP_STACK_OVERFLOW;
          return gTrapCode;
        }
        gSp = gSp - alignedBytes;
        memory.fill(gSp, 0, alignedBytes);
        pushRaw(<i64>gSp);
        break;
      }

      case OP_RET: {
        let retVal: i64 = popRaw();
        gLastReturnBits = retVal;
        if (gCallSp <= 0) {
          return TRAP_NONE;
        }
        gCallSp--;
        let frameSlot: u32 = CALL_STACK_BASE + (<u32>gCallSp * CALL_FRAME_STRIDE);
        gPc = load<i32>(frameSlot);
        gFp = load<u32>(frameSlot + 4);
        gSp = load<u32>(frameSlot + 8);
        gOpSp = load<i32>(frameSlot + 12);
        gVarArgPtr = load<u32>(frameSlot + 16);
        pushRaw(retVal);
        if (gCallSp == stopCallDepth) {
          return TRAP_NONE;
        }
        break;
      }

      case OP_RET_VOID: {
        gLastReturnBits = 0;
        if (gCallSp <= 0) {
          return TRAP_NONE;
        }
        gCallSp--;
        let frameSlot: u32 = CALL_STACK_BASE + (<u32>gCallSp * CALL_FRAME_STRIDE);
        gPc = load<i32>(frameSlot);
        gFp = load<u32>(frameSlot + 4);
        gSp = load<u32>(frameSlot + 8);
        gOpSp = load<i32>(frameSlot + 12);
        gVarArgPtr = load<u32>(frameSlot + 16);
        pushRaw(0);
        if (gCallSp == stopCallDepth) {
          return TRAP_NONE;
        }
        break;
      }

      // ── In-WASM libc memory & string intrinsics ─────────────────────────────
      case OP_BUILTIN_MALLOC: {
        let size: u32 = <u32>popRaw();
        pushRaw(<i64>vm_alloc(size));
        break;
      }
      case OP_BUILTIN_CALLOC: {
        let elemSize: u32 = <u32>popRaw();
        let count: u32 = <u32>popRaw();
        let total: u32 = count * elemSize;
        let ptr: u32 = vm_alloc(total);
        if (ptr != 0 && total > 0) memory.fill(ptr, 0, total);
        pushRaw(<i64>ptr);
        break;
      }
      case OP_BUILTIN_REALLOC: {
        let newSize: u32 = <u32>popRaw();
        let ptr: u32 = <u32>popRaw();
        pushRaw(<i64>vm_realloc(ptr, newSize));
        break;
      }
      case OP_BUILTIN_FREE: {
        vm_free(<u32>popRaw());
        pushRaw(0);
        break;
      }
      case OP_BUILTIN_MEMCPY:
      case OP_BUILTIN_MEMMOVE: {
        let n: u32 = <u32>popRaw();
        let src: u32 = <u32>popRaw();
        let dst: u32 = <u32>popRaw();
        if (n > 0 && validAddr(dst) && validAddr(src)) {
          memory.copy(dst, src, n);
        }
        pushRaw(<i64>dst);
        break;
      }
      case OP_BUILTIN_MEMSET: {
        let n: u32 = <u32>popRaw();
        let val: u8 = <u8>(<i32>popRaw());
        let dst: u32 = <u32>popRaw();
        if (n > 0 && validAddr(dst)) {
          memory.fill(dst, val, n);
        }
        pushRaw(<i64>dst);
        break;
      }
      case OP_BUILTIN_MEMCMP: {
        let n: u32 = <u32>popRaw();
        let b: u32 = <u32>popRaw();
        let a: u32 = <u32>popRaw();
        let diff: i32 = 0;
        if (validAddr(a) && validAddr(b)) {
          for (let i: u32 = 0; i < n; i++) {
            let va: u8 = load<u8>(a + i);
            let vb: u8 = load<u8>(b + i);
            if (va != vb) {
              diff = <i32>va - <i32>vb;
              break;
            }
          }
        }
        pushRaw(<i64>diff);
        break;
      }
      case OP_BUILTIN_STRLEN: {
        let s: u32 = <u32>popRaw();
        pushRaw(<i64>c_strlen(s));
        break;
      }
      case OP_BUILTIN_STRCMP: {
        let b: u32 = <u32>popRaw();
        let a: u32 = <u32>popRaw();
        pushRaw(<i64>c_strcmp(a, b, 0, false));
        break;
      }
      case OP_BUILTIN_STRNCMP: {
        let n: u32 = <u32>popRaw();
        let b: u32 = <u32>popRaw();
        let a: u32 = <u32>popRaw();
        pushRaw(<i64>c_strcmp(a, b, n, true));
        break;
      }
      case OP_BUILTIN_STRCPY: {
        let src: u32 = <u32>popRaw();
        let dst: u32 = <u32>popRaw();
        if (validAddr(dst) && validAddr(src)) {
          let len: u32 = c_strlen(src);
          memory.copy(dst, src, len + 1);
        }
        pushRaw(<i64>dst);
        break;
      }
      case OP_BUILTIN_STRNCPY: {
        let n: u32 = <u32>popRaw();
        let src: u32 = <u32>popRaw();
        let dst: u32 = <u32>popRaw();
        if (validAddr(dst) && validAddr(src)) {
          let i: u32 = 0;
          while (i < n) {
            let c: u8 = load<u8>(src + i);
            store<u8>(dst + i, c);
            i++;
            if (c == 0) break;
          }
          while (i < n) {
            store<u8>(dst + i, 0);
            i++;
          }
        }
        pushRaw(<i64>dst);
        break;
      }
      case OP_BUILTIN_STRCAT: {
        let src: u32 = <u32>popRaw();
        let dst: u32 = <u32>popRaw();
        if (validAddr(dst) && validAddr(src)) {
          let dstLen: u32 = c_strlen(dst);
          let srcLen: u32 = c_strlen(src);
          memory.copy(dst + dstLen, src, srcLen + 1);
        }
        pushRaw(<i64>dst);
        break;
      }

      // ── Simulation & Host Syscalls ──────────────────────────────────────────
      case OP_READ_PORT:
        pushF64(host_read_port(imm));
        break;

      case OP_WRITE_PORT:
        host_write_port(imm, popF64());
        break;

      case OP_READ_SPECIAL:
        pushF64(host_read_special(imm));
        break;

      case OP_READ_STATE_REAL: {
        let idx: i32 = <i32>popRaw();
        pushF64(host_read_state_real(idx));
        break;
      }

      case OP_WRITE_STATE_REAL: {
        let val: f64 = popF64();
        let idx: i32 = <i32>popRaw();
        host_write_state_real(idx, val);
        break;
      }

      case OP_READ_STATE_INT: {
        let idx: i32 = <i32>popRaw();
        pushRaw(<i64>host_read_state_int(idx));
        break;
      }

      case OP_WRITE_STATE_INT: {
        let val: i32 = <i32>popRaw();
        let idx: i32 = <i32>popRaw();
        host_write_state_int(idx, val);
        break;
      }

      case OP_ON_STMT:
        if (gDebugEnabled != 0) host_on_stmt(imm);
        break;

      case OP_HOST_CALL_ARG: {
        let slot: u32 = <u32>(imm & 0xff);
        let tag: i32 = (imm >> 8) & 0xff;
        let val: i64 = popRaw();
        let slotAddr: u32 = HOST_ARGS_BASE + (slot << 4);
        store<i64>(slotAddr, val);
        store<i32>(slotAddr + 8, tag);
        break;
      }

      case OP_HOST_STDLIB_CALL: {
        let callId: i32 = imm & 0xffff;
        let argCount: i32 = (imm >> 16) & 0xff;
        let status: i32 = host_stdlib_call(callId, argCount);
        if (status != 0) {
          gTrapCode = TRAP_HOST_EXIT;
          return TRAP_HOST_EXIT;
        }
        pushRaw(load<i64>(HOST_RET_ADDR));
        break;
      }

      case OP_SETJMP: {
        let bufPtr: u32 = <u32>popRaw();
        if (!validAddr(bufPtr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        store<i32>(bufPtr, gPc);
        store<u32>(bufPtr + 4, gFp);
        store<u32>(bufPtr + 8, gSp);
        store<i32>(bufPtr + 12, gOpSp);
        store<i32>(bufPtr + 16, gCallSp);
        store<u32>(bufPtr + 20, gVarArgPtr);
        pushRaw(0);
        break;
      }

      case OP_LONGJMP: {
        let val: i32 = <i32>popRaw();
        let bufPtr: u32 = <u32>popRaw();
        if (!validAddr(bufPtr)) {
          gTrapCode = TRAP_NULL_DEREF;
          return gTrapCode;
        }
        gPc = load<i32>(bufPtr);
        gFp = load<u32>(bufPtr + 4);
        gSp = load<u32>(bufPtr + 8);
        gOpSp = load<i32>(bufPtr + 12);
        gCallSp = load<i32>(bufPtr + 16);
        gVarArgPtr = load<u32>(bufPtr + 20);
        pushRaw(<i64>(val == 0 ? 1 : val));
        break;
      }

      default:
        gTrapCode = TRAP_BAD_OPCODE;
        return gTrapCode;
    }
  }

  gTrapCode = TRAP_STEP_LIMIT;
  return TRAP_STEP_LIMIT;
}

export function vm_exec(entryPc: i32, frameSize: i32, maxSteps: i32): i32 {
  vm_reset_stack();
  let alignedSize: u32 = align16(<u32>(frameSize > 0 ? frameSize : 16));
  if (gSp < gStackLimit + alignedSize) {
    gTrapCode = TRAP_STACK_OVERFLOW;
    return gTrapCode;
  }
  gSp = gSp - alignedSize;
  gFp = gSp;
  gPc = entryPc;
  return vm_run_loop(-1, maxSteps > 0 ? maxSteps : 5000000);
}

export function vm_invoke_func(funcIdx: i32, arg0: i64, arg1: i64, argCount: i32): i64 {
  let savedPc: i32 = gPc;
  let savedCallDepth: i32 = gCallSp;
  let savedOpSp: i32 = gOpSp;

  if (argCount >= 1) pushRaw(arg0);
  if (argCount >= 2) pushRaw(arg1);

  if (!enterFunction(funcIdx, savedPc, argCount)) {
    gPc = savedPc;
    gOpSp = savedOpSp;
    gCallSp = savedCallDepth;
    return 0;
  }

  vm_run_loop(savedCallDepth, 200000);
  let res: i64 = gOpSp > savedOpSp ? popRaw() : gLastReturnBits;
  gPc = savedPc;
  gOpSp = savedOpSp;
  gCallSp = savedCallDepth;
  return res;
}
