// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Typed C11 Linear-Memory ABI Layout & Bytecode Compiler.
 *
 * Compiles parsed procedural C AST (`CStmt[]` + `CProgramTypeMetadata`) into
 * flat, self-contained bytecode & memory image segments for the `c-vm.wasm`
 * linear-memory virtual machine.
 */

import {
  getCProgramTypeMetadata,
  type CExpr,
  type CFieldDef,
  type CInitItem,
  type CStmt,
  type CStructDef,
  type CTypedefDef,
} from "../ast.js";
import { VM_ARG_TAG, VM_MEM, VM_OP } from "./vm-opcodes.js";

export type PrimKind = "void" | "bool" | "i8" | "u8" | "i16" | "u16" | "i32" | "u32" | "i64" | "u64" | "f32" | "f64";

export interface CStructFieldLayout {
  name: string;
  offset: number;
  type: CTypeInfo;
  isAnonymous?: boolean | undefined;
  alignOverride?: number | undefined;
  bitOffset?: number | undefined;
  bitWidth?: number | undefined;
  isSignedBitfield?: boolean | undefined;
  is64Bitfield?: boolean | undefined;
}

export type CTypeInfo =
  | { kind: "prim"; prim: PrimKind; size: number; align: number }
  | { kind: "ptr"; pointee: CTypeInfo; isFnPtr?: boolean | undefined; size: 4; align: 4 }
  | { kind: "array"; elem: CTypeInfo; length: number; size: number; align: number }
  | {
      kind: "struct";
      name: string;
      isUnion: boolean;
      size: number;
      align: number;
      fields: Map<string, CStructFieldLayout>;
      fieldList: CStructFieldLayout[];
    };

export interface CompiledVarSymbol {
  name: string;
  storage: "local" | "global";
  /** Stack frame offset (if local) or DATA_BASE-relative byte offset (if global). */
  offset: number;
  type: CTypeInfo;
  isStatic?: boolean | undefined;
  isVla?: boolean | undefined;
  vlaByteSizeOffset?: number | undefined;
  initGuardOffset?: number | undefined;
  isPointerParam?: boolean | undefined;
  pointerTargetOffset?: number | undefined;
  pointeeType?: CTypeInfo | undefined;
}

export interface CompiledFuncInfo {
  index: number;
  name: string;
  entryPc: number;
  frameSize: number;
  returnType: CTypeInfo;
  isVariadic?: boolean | undefined;
  stackParamCount?: number | undefined;
  params: { name: string; type: CTypeInfo; offset: number }[];
  locals: CompiledVarSymbol[];
  stmtScopes: { line: number; locals: CompiledVarSymbol[] }[];
}

export interface CompiledWasmCProgram {
  insns: Int32Array;
  insnCount: number;
  f64Pool: Float64Array;
  i64Pool: BigInt64Array;
  rodata: Uint8Array;
  dataInit: Uint8Array;
  functions: CompiledFuncInfo[];
  funcByName: Map<string, CompiledFuncInfo>;
  entryFuncName?: string | undefined;
  entryPc: number;
  entryFrameSize: number;
  globals: CompiledVarSymbol[];
  globalByName: Map<string, CompiledVarSymbol>;
  entryParamGlobals: Map<string, CompiledVarSymbol>;
  hostCallNames: string[];
  portNames: string[];
  portIdByName: Map<string, number>;
  staticVarNames: ReadonlySet<string>;
}

interface CTypeRegistry {
  structs: Map<string, CTypeInfo>;
  typedefs: Map<string, CTypedefDef>;
  enums: Map<string, number>;
}

const PRIM_TYPES: Record<PrimKind, CTypeInfo> = {
  void: { kind: "prim", prim: "void", size: 0, align: 1 },
  bool: { kind: "prim", prim: "bool", size: 1, align: 1 },
  i8: { kind: "prim", prim: "i8", size: 1, align: 1 },
  u8: { kind: "prim", prim: "u8", size: 1, align: 1 },
  i16: { kind: "prim", prim: "i16", size: 2, align: 2 },
  u16: { kind: "prim", prim: "u16", size: 2, align: 2 },
  i32: { kind: "prim", prim: "i32", size: 4, align: 4 },
  u32: { kind: "prim", prim: "u32", size: 4, align: 4 },
  i64: { kind: "prim", prim: "i64", size: 8, align: 8 },
  u64: { kind: "prim", prim: "u64", size: 8, align: 8 },
  f32: { kind: "prim", prim: "f32", size: 4, align: 4 },
  f64: { kind: "prim", prim: "f64", size: 8, align: 8 },
};

const BUILTIN_CONSTANTS: Record<string, { value: number; prim: PrimKind }> = {
  errno: { value: 0, prim: "i32" },
  stdin: { value: 0, prim: "i32" },
  stdout: { value: 1, prim: "i32" },
  stderr: { value: 2, prim: "i32" },
  INFINITY: { value: Number.POSITIVE_INFINITY, prim: "f64" },
  NAN: { value: Number.NaN, prim: "f64" },
  HUGE_VAL: { value: Number.POSITIVE_INFINITY, prim: "f64" },
  M_PI: { value: Math.PI, prim: "f64" },
  M_E: { value: Math.E, prim: "f64" },
  M_SQRT2: { value: Math.SQRT2, prim: "f64" },
  M_LN2: { value: Math.LN2, prim: "f64" },
  INT_MAX: { value: 2147483647, prim: "i32" },
  INT_MIN: { value: -2147483648, prim: "i32" },
  UINT_MAX: { value: 4294967295, prim: "u32" },
  EOF: { value: -1, prim: "i32" },
  SEEK_SET: { value: 0, prim: "i32" },
  SEEK_CUR: { value: 1, prim: "i32" },
  SEEK_END: { value: 2, prim: "i32" },
  CLOCK_REALTIME: { value: 0, prim: "i32" },
  CLOCK_MONOTONIC: { value: 1, prim: "i32" },
  CLOCKS_PER_SEC: { value: 1000000, prim: "i64" },
  ENOENT: { value: 2, prim: "i32" },
  EBADF: { value: 9, prim: "i32" },
  EINVAL: { value: 22, prim: "i32" },
  EDOM: { value: 33, prim: "i32" },
  ERANGE: { value: 34, prim: "i32" },
  FE_TONEAREST: { value: 0, prim: "i32" },
  FE_DOWNWARD: { value: 0x400, prim: "i32" },
  FE_UPWARD: { value: 0x800, prim: "i32" },
  FE_TOWARDZERO: { value: 0xc00, prim: "i32" },
  FE_INVALID: { value: 1, prim: "i32" },
  FE_DIVBYZERO: { value: 4, prim: "i32" },
  FE_OVERFLOW: { value: 8, prim: "i32" },
  FE_UNDERFLOW: { value: 16, prim: "i32" },
  FE_INEXACT: { value: 32, prim: "i32" },
  FE_ALL_EXCEPT: { value: 63, prim: "i32" },
  F_OK: { value: 0, prim: "i32" },
  X_OK: { value: 1, prim: "i32" },
  W_OK: { value: 2, prim: "i32" },
  R_OK: { value: 4, prim: "i32" },
  PTHREAD_MUTEX_INITIALIZER: { value: 0, prim: "i32" },
  mtx_plain: { value: 0, prim: "i32" },
  mtx_recursive: { value: 1, prim: "i32" },
  mtx_timed: { value: 2, prim: "i32" },
  true: { value: 1, prim: "bool" },
  false: { value: 0, prim: "bool" },
};

const IN_WASM_BUILTINS = new Set<string>([
  "malloc",
  "calloc",
  "realloc",
  "free",
  "memcpy",
  "memmove",
  "memset",
  "memcmp",
  "strlen",
  "strcmp",
  "strncmp",
  "strcpy",
  "strncpy",
  "strcat",
]);

function alignUp(value: number, align: number): number {
  const a = align > 1 ? align : 1;
  return Math.ceil(value / a) * a;
}

function makePtrType(pointee: CTypeInfo, isFnPtr?: boolean): CTypeInfo {
  return { kind: "ptr", pointee, isFnPtr, size: 4, align: 4 };
}

function makeArrayType(elem: CTypeInfo, length: number): CTypeInfo {
  const safeLen = Math.max(0, length);
  return {
    kind: "array",
    elem,
    length: safeLen,
    size: elem.size * safeLen,
    align: elem.align,
  };
}

function applyArrayDims(elem: CTypeInfo, dims?: number[]): CTypeInfo {
  let res = elem;
  if (dims && dims.length > 0) {
    for (let i = dims.length - 1; i >= 0; i--) {
      res = makeArrayType(res, dims[i]!);
    }
  }
  return res;
}

function isFloatPrim(prim: PrimKind): boolean {
  return prim === "f32" || prim === "f64";
}

function isInt64Prim(prim: PrimKind): boolean {
  return prim === "i64" || prim === "u64";
}

function isPointerType(t: CTypeInfo): t is Extract<CTypeInfo, { kind: "ptr" }> {
  return t.kind === "ptr";
}

function isScalarType(t: CTypeInfo): boolean {
  return t.kind === "prim" || t.kind === "ptr";
}

function buildStructLayout(name: string, isUnion: boolean, rawFields: CStructFieldLayout[]): CTypeInfo {
  const fields = new Map<string, CStructFieldLayout>();
  const fieldList: CStructFieldLayout[] = [];
  let maxAlign = 1;
  let offset = 0;
  let unitOffset = -1;
  let unitBitCursor = 0;

  for (const f of rawFields) {
    if (!isUnion && f.bitWidth !== undefined && f.bitWidth <= 64) {
      if (f.bitWidth === 0) {
        // `: 0` unnamed bitfield forces alignment boundary to next storage unit
        unitOffset = -1;
        unitBitCursor = 0;
        continue;
      }
      const is64 = f.bitWidth > 32 || (f.type.kind === "prim" && (f.type.prim === "i64" || f.type.prim === "u64"));
      const unitBits = is64 ? 64 : 32;
      const unitBytes = is64 ? 8 : 4;
      if (
        unitOffset < 0 ||
        unitBitCursor + f.bitWidth > unitBits ||
        (fieldList.length > 0 && Boolean(fieldList[fieldList.length - 1]?.is64Bitfield) !== is64)
      ) {
        unitOffset = alignUp(offset, unitBytes);
        unitBitCursor = 0;
        offset = unitOffset + unitBytes;
        maxAlign = Math.max(maxAlign, unitBytes);
      }
      if (f.name) {
        const placed: CStructFieldLayout = {
          name: f.name,
          offset: unitOffset,
          type: f.type,
          bitOffset: unitBitCursor,
          bitWidth: f.bitWidth,
          isSignedBitfield: f.isSignedBitfield,
          is64Bitfield: is64,
        };
        fields.set(f.name, placed);
        fieldList.push(placed);
      }
      unitBitCursor += f.bitWidth;
      continue;
    }

    unitOffset = -1;
    unitBitCursor = 0;
    const fAlign = Math.max(1, f.type.align, f.alignOverride ?? 1);
    maxAlign = Math.max(maxAlign, fAlign);
    const fOffset = isUnion ? 0 : alignUp(offset, fAlign);

    // Flatten anonymous nested struct/union members directly into enclosing struct/union
    if (f.isAnonymous && f.type.kind === "struct") {
      for (const sub of f.type.fieldList) {
        const promoted: CStructFieldLayout = {
          ...sub,
          offset: fOffset + sub.offset,
        };
        fields.set(sub.name, promoted);
        fieldList.push(promoted);
      }
      if (isUnion) {
        offset = Math.max(offset, f.type.size);
      } else {
        offset = fOffset + f.type.size;
      }
      continue;
    }

    const placed: CStructFieldLayout = { name: f.name, offset: fOffset, type: f.type };
    fields.set(f.name, placed);
    fieldList.push(placed);
    // Flexible array members (`T data[]` with length === 0) occupy 0 trailing bytes
    const memberSize = f.type.kind === "array" && f.type.length === 0 ? 0 : f.type.size;
    if (isUnion) {
      offset = Math.max(offset, memberSize);
    } else {
      offset = fOffset + memberSize;
    }
  }

  const totalSize = Math.max(1, alignUp(offset, maxAlign));
  return {
    kind: "struct",
    name,
    isUnion,
    size: totalSize,
    align: maxAlign,
    fields,
    fieldList,
  };
}

function createInitialTypeRegistry(stmts: CStmt[]): CTypeRegistry {
  const registry: CTypeRegistry = {
    structs: new Map<string, CTypeInfo>(),
    typedefs: new Map<string, CTypedefDef>(),
    enums: new Map<string, number>(),
  };

  // Pre-seed POSIX & C11 structs
  const timespec = buildStructLayout("struct timespec", false, [
    { name: "tv_sec", offset: 0, type: PRIM_TYPES.i64 },
    { name: "tv_nsec", offset: 8, type: PRIM_TYPES.i64 },
  ]);
  const timeval = buildStructLayout("struct timeval", false, [
    { name: "tv_sec", offset: 0, type: PRIM_TYPES.i64 },
    { name: "tv_usec", offset: 8, type: PRIM_TYPES.i64 },
  ]);
  const tmFields = [
    "tm_sec",
    "tm_min",
    "tm_hour",
    "tm_mday",
    "tm_mon",
    "tm_year",
    "tm_wday",
    "tm_yday",
    "tm_isdst",
  ].map((n, i) => ({ name: n, offset: i * 4, type: PRIM_TYPES.i32 }));
  const structTm = buildStructLayout("struct tm", false, tmFields);
  const structStat = buildStructLayout("struct stat", false, [
    { name: "st_dev", offset: 0, type: PRIM_TYPES.u64 },
    { name: "st_ino", offset: 8, type: PRIM_TYPES.u64 },
    { name: "st_mode", offset: 16, type: PRIM_TYPES.u32 },
    { name: "st_nlink", offset: 20, type: PRIM_TYPES.u32 },
    { name: "st_uid", offset: 24, type: PRIM_TYPES.u32 },
    { name: "st_gid", offset: 28, type: PRIM_TYPES.u32 },
    { name: "st_size", offset: 32, type: PRIM_TYPES.i64 },
    { name: "st_atime", offset: 40, type: PRIM_TYPES.i64 },
    { name: "st_mtime", offset: 48, type: PRIM_TYPES.i64 },
    { name: "st_ctime", offset: 56, type: PRIM_TYPES.i64 },
  ]);

  registry.structs.set("struct timespec", timespec);
  registry.structs.set("timespec", timespec);
  registry.structs.set("struct timeval", timeval);
  registry.structs.set("timeval", timeval);
  registry.structs.set("struct tm", structTm);
  registry.structs.set("tm", structTm);
  registry.structs.set("struct stat", structStat);
  registry.structs.set("stat", structStat);

  const complexF64 = buildStructLayout("struct __complex_f64", false, [
    { name: "__re", offset: 0, type: PRIM_TYPES.f64 },
    { name: "__im", offset: 8, type: PRIM_TYPES.f64 },
  ]);
  registry.structs.set("struct __complex_f64", complexF64);
  registry.structs.set("__complex_f64", complexF64);

  const structDirent = buildStructLayout("struct dirent", false, [
    { name: "d_ino", offset: 0, type: PRIM_TYPES.u32 },
    { name: "d_type", offset: 4, type: PRIM_TYPES.u8 },
    { name: "d_name", offset: 5, type: makeArrayType(PRIM_TYPES.i8, 256) },
  ]);
  registry.structs.set("struct dirent", structDirent);
  registry.structs.set("dirent", structDirent);

  const structRegexT = buildStructLayout("struct regex_t", false, [
    { name: "re_nsub", offset: 0, type: PRIM_TYPES.u32 },
    { name: "_pattern", offset: 4, type: makePtrType(PRIM_TYPES.void) },
  ]);
  registry.structs.set("struct regex_t", structRegexT);
  registry.structs.set("regex_t", structRegexT);

  const structRegmatchT = buildStructLayout("struct regmatch_t", false, [
    { name: "rm_so", offset: 0, type: PRIM_TYPES.i32 },
    { name: "rm_eo", offset: 4, type: PRIM_TYPES.i32 },
  ]);
  registry.structs.set("struct regmatch_t", structRegmatchT);
  registry.structs.set("regmatch_t", structRegmatchT);

  const meta = getCProgramTypeMetadata(stmts);
  if (meta) {
    for (const [alias, td] of meta.typedefs.entries()) {
      registry.typedefs.set(alias, td);
    }
    for (const [k, v] of meta.enums.entries()) {
      registry.enums.set(k, v);
    }
    for (const [, sdef] of meta.structs.entries()) {
      registerStructDef(registry, sdef);
    }
  }

  for (const s of stmts) {
    if (s.kind === "typedef") {
      registry.typedefs.set(s.alias, {
        alias: s.alias,
        targetType: s.targetType,
        isPointer: s.isPointer,
        pointerDepth: s.pointerDepth,
        isFunctionPointer: s.isFunctionPointer,
      });
    } else if (s.kind === "enumDef") {
      let nextVal = 0;
      for (const ev of s.values) {
        if (typeof ev.value === "number") {
          nextVal = Math.trunc(ev.value);
        } else if (ev.value && ev.value.kind === "number") {
          nextVal = Math.trunc(ev.value.value);
        }
        registry.enums.set(ev.name, nextVal);
        nextVal++;
      }
    } else if (s.kind === "structDef") {
      registerStructDef(registry, s);
    }
  }

  return registry;
}

function registerStructDef(registry: CTypeRegistry, sdef: CStructDef): void {
  // Insert placeholder first so self-referential struct pointers (e.g., struct Node *next) resolve cleanly.
  const placeholder: CTypeInfo = {
    kind: "struct",
    name: sdef.name,
    isUnion: sdef.isUnion,
    size: 4,
    align: 4,
    fields: new Map(),
    fieldList: [],
  };
  registry.structs.set(sdef.name, placeholder);
  const shortName = sdef.name.replace(/^(struct|union)\s+/, "");
  if (shortName && shortName !== sdef.name) {
    registry.structs.set(shortName, placeholder);
  }

  const rawFields: CStructFieldLayout[] = sdef.fields.map((f: CFieldDef) => {
    let ft = resolveCType(registry, f.type, f.pointerDepth ?? (f.isPointer ? 1 : 0), f.isFunctionPointer);
    const dims = f.arrayDims ?? (f.arraySize !== undefined ? [f.arraySize] : undefined);
    ft = applyArrayDims(ft, dims);
    const isSignedBf =
      ft.kind === "prim" && (ft.prim === "i8" || ft.prim === "i16" || ft.prim === "i32" || ft.prim === "i64");
    const alignOverride =
      f.alignOverride ?? (f.alignOverrideType ? resolveCType(registry, f.alignOverrideType).align : undefined);
    return {
      name: f.name,
      offset: 0,
      type: ft,
      ...(f.isAnonymous ? { isAnonymous: true } : {}),
      ...(alignOverride !== undefined ? { alignOverride } : {}),
      ...(f.bitWidth !== undefined ? { bitWidth: f.bitWidth, isSignedBitfield: isSignedBf } : {}),
    };
  });

  const laidOut = buildStructLayout(sdef.name, sdef.isUnion, rawFields);
  if (laidOut.kind === "struct" && placeholder.kind === "struct") {
    placeholder.size = laidOut.size;
    placeholder.align = laidOut.align;
    placeholder.fields = laidOut.fields;
    placeholder.fieldList = laidOut.fieldList;
  }
}

function resolveCType(
  registry: CTypeRegistry,
  typeStr: string,
  extraPtrDepth = 0,
  isFnPtr = false,
  visited = new Set<string>(),
): CTypeInfo {
  let clean = typeStr
    .replace(/\b(const|volatile|restrict|static|extern|auto|register|inline)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  let stars = extraPtrDepth;
  while (clean.endsWith("*")) {
    stars++;
    clean = clean.slice(0, -1).trim();
  }

  const trailingDims: number[] = [];
  for (;;) {
    const m = /\[([0-9]*)\]$/.exec(clean);
    if (!m) break;
    trailingDims.unshift(m[1] ? parseInt(m[1], 10) : 0);
    clean = clean.slice(0, m.index).trim();
  }

  let base: CTypeInfo | undefined;

  if (registry.structs.has(clean)) {
    base = registry.structs.get(clean)!;
  } else if (registry.typedefs.has(clean) && !visited.has(clean)) {
    const td = registry.typedefs.get(clean)!;
    const nextVisited = new Set(visited);
    nextVisited.add(clean);
    base = resolveCType(
      registry,
      td.targetType,
      td.pointerDepth ?? (td.isPointer ? 1 : 0),
      td.isFunctionPointer,
      nextVisited,
    );
  } else {
    const lower = clean.toLowerCase();
    if (lower === "void") base = PRIM_TYPES.void;
    else if (lower === "bool" || lower === "_bool") base = PRIM_TYPES.bool;
    else if (lower === "signed char" || lower === "int8_t" || lower === "char") base = PRIM_TYPES.i8;
    else if (lower === "unsigned char" || lower === "uint8_t") base = PRIM_TYPES.u8;
    else if (lower === "short" || lower === "short int" || lower === "signed short" || lower === "int16_t") {
      base = PRIM_TYPES.i16;
    } else if (
      lower === "unsigned short" ||
      lower === "unsigned short int" ||
      lower === "uint16_t" ||
      lower === "char16_t"
    ) {
      base = PRIM_TYPES.u16;
    } else if (
      lower === "int" ||
      lower === "signed" ||
      lower === "signed int" ||
      lower === "int32_t" ||
      lower === "long" ||
      lower === "long int" ||
      lower === "signed long" ||
      lower === "ssize_t" ||
      lower === "ptrdiff_t" ||
      lower === "intptr_t" ||
      lower === "pthread_mutex_t" ||
      lower === "sem_t" ||
      lower === "mtx_t" ||
      lower === "file" ||
      lower === "mbstate_t" ||
      lower.startsWith("enum ")
    ) {
      base = PRIM_TYPES.i32;
    } else if (
      lower === "unsigned" ||
      lower === "unsigned int" ||
      lower === "unsigned long" ||
      lower === "uint32_t" ||
      lower === "char32_t" ||
      lower === "size_t" ||
      lower === "uintptr_t"
    ) {
      base = PRIM_TYPES.u32;
    } else if (
      lower === "long long" ||
      lower === "long long int" ||
      lower === "signed long long" ||
      lower === "int64_t" ||
      lower === "clock_t" ||
      lower === "time_t"
    ) {
      base = PRIM_TYPES.i64;
    } else if (lower === "unsigned long long" || lower === "uint64_t") {
      base = PRIM_TYPES.u64;
    } else if (lower === "float" || lower === "float32_t") {
      base = PRIM_TYPES.f32;
    } else if (lower === "double" || lower === "long double" || lower === "float64_t" || lower === "real_t") {
      base = PRIM_TYPES.f64;
    } else if (lower === "real_t" || clean === "real_T" || clean === "time_T") {
      base = PRIM_TYPES.f64;
    } else if (
      lower === "_complex" ||
      lower === "double _complex" ||
      lower === "float _complex" ||
      lower === "long double _complex" ||
      lower === "_complex double" ||
      lower === "_complex float"
    ) {
      base = registry.structs.get("struct __complex_f64") ?? PRIM_TYPES.f64;
    } else if (clean === "va_list" || lower === "__builtin_va_list") {
      base = makePtrType(PRIM_TYPES.u8);
    } else if (clean === "jmp_buf") {
      base = makeArrayType(PRIM_TYPES.i32, 8);
    } else {
      base = PRIM_TYPES.i32;
    }
  }

  if (trailingDims.length > 0) {
    base = applyArrayDims(base, trailingDims);
  }
  for (let i = 0; i < stars; i++) {
    base = makePtrType(base, isFnPtr && i === stars - 1);
  }
  if (isFnPtr && stars === 0) {
    base = makePtrType(base, true);
  }
  return base;
}

function unescapeCString(raw: string): Uint8Array {
  const chars: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\" || i + 1 >= raw.length) {
      const encoded = new TextEncoder().encode(ch);
      for (const b of encoded) chars.push(b);
      continue;
    }
    const next = raw[++i]!;
    switch (next) {
      case "n":
        chars.push(10);
        break;
      case "r":
        chars.push(13);
        break;
      case "t":
        chars.push(9);
        break;
      case "b":
        chars.push(8);
        break;
      case "f":
        chars.push(12);
        break;
      case "v":
        chars.push(11);
        break;
      case "a":
        chars.push(7);
        break;
      case "\\":
        chars.push(92);
        break;
      case '"':
        chars.push(34);
        break;
      case "'":
        chars.push(39);
        break;
      case "0":
        if (i + 1 < raw.length && raw[i + 1]! >= "0" && raw[i + 1]! <= "7") {
          let oct = "0";
          while (i + 1 < raw.length && oct.length < 3 && raw[i + 1]! >= "0" && raw[i + 1]! <= "7") {
            oct += raw[++i]!;
          }
          chars.push(Number.parseInt(oct, 8) & 0xff);
        } else {
          chars.push(0);
        }
        break;
      case "x": {
        let hex = "";
        while (i + 1 < raw.length && hex.length < 2 && /[0-9a-fA-F]/.test(raw[i + 1]!)) {
          hex += raw[++i]!;
        }
        chars.push(hex ? Number.parseInt(hex, 16) & 0xff : 120);
        break;
      }
      default: {
        if (next >= "1" && next <= "7") {
          let oct = next;
          while (i + 1 < raw.length && oct.length < 3 && raw[i + 1]! >= "0" && raw[i + 1]! <= "7") {
            oct += raw[++i]!;
          }
          chars.push(Number.parseInt(oct, 8) & 0xff);
        } else {
          const encoded = new TextEncoder().encode(next);
          for (const b of encoded) chars.push(b);
        }
      }
    }
  }
  chars.push(0);
  return Uint8Array.from(chars);
}

function getStdlibReturnType(callee: string, argTypes: CTypeInfo[], registry: CTypeRegistry): CTypeInfo {
  if (callee === "bsearch") {
    return argTypes[0] && isPointerType(argTypes[0]) ? makePtrType(PRIM_TYPES.void) : PRIM_TYPES.f64;
  }
  if (
    callee === "sinf" ||
    callee === "cosf" ||
    callee === "tanf" ||
    callee === "asinf" ||
    callee === "acosf" ||
    callee === "atanf" ||
    callee === "atan2f" ||
    callee === "sinhf" ||
    callee === "coshf" ||
    callee === "tanhf" ||
    callee === "expf" ||
    callee === "exp2f" ||
    callee === "logf" ||
    callee === "log10f" ||
    callee === "log2f" ||
    callee === "powf" ||
    callee === "sqrtf" ||
    callee === "cbrtf" ||
    callee === "hypotf" ||
    callee === "fabsf" ||
    callee === "fmodf" ||
    callee === "fmaf" ||
    callee === "fminf" ||
    callee === "fmaxf" ||
    callee === "floorf" ||
    callee === "ceilf" ||
    callee === "truncf" ||
    callee === "roundf"
  ) {
    return PRIM_TYPES.f32;
  }
  if (
    callee === "sin" ||
    callee === "cos" ||
    callee === "tan" ||
    callee === "asin" ||
    callee === "acos" ||
    callee === "atan" ||
    callee === "atan2" ||
    callee === "sinh" ||
    callee === "cosh" ||
    callee === "tanh" ||
    callee === "asinh" ||
    callee === "acosh" ||
    callee === "atanh" ||
    callee === "exp" ||
    callee === "exp2" ||
    callee === "expm1" ||
    callee === "log" ||
    callee === "log10" ||
    callee === "log2" ||
    callee === "log1p" ||
    callee === "pow" ||
    callee === "sqrt" ||
    callee === "cbrt" ||
    callee === "hypot" ||
    callee === "fabs" ||
    callee === "fmod" ||
    callee === "remainder" ||
    callee === "fma" ||
    callee === "fmin" ||
    callee === "fmax" ||
    callee === "fdim" ||
    callee === "floor" ||
    callee === "ceil" ||
    callee === "trunc" ||
    callee === "round" ||
    callee === "lround" ||
    callee === "rint" ||
    callee === "copysign" ||
    callee === "ldexp" ||
    callee === "frexp" ||
    callee === "atof" ||
    callee === "strtod" ||
    callee === "difftime"
  ) {
    return PRIM_TYPES.f64;
  }
  if (
    callee === "fopen" ||
    callee === "strtok" ||
    callee === "strchr" ||
    callee === "strrchr" ||
    callee === "strstr" ||
    callee === "strdup" ||
    callee === "getcwd" ||
    callee === "fgets" ||
    callee === "setlocale"
  ) {
    return makePtrType(PRIM_TYPES.i8);
  }
  if (callee === "wcscpy" || callee === "wcsncpy" || callee === "wcscat") {
    return makePtrType(PRIM_TYPES.i32);
  }
  if (
    callee === "wcslen" ||
    callee === "mbstowcs" ||
    callee === "wcstombs" ||
    callee === "mbrtoc16" ||
    callee === "c16rtomb" ||
    callee === "mbrtoc32" ||
    callee === "c32rtomb"
  ) {
    return PRIM_TYPES.u32;
  }
  if (callee === "localtime" || callee === "gmtime") {
    return makePtrType(registry.structs.get("struct tm") ?? PRIM_TYPES.i32);
  }
  if (callee === "readdir") {
    return makePtrType(registry.structs.get("struct dirent") ?? PRIM_TYPES.i32);
  }
  if (callee === "opendir") {
    return makePtrType(PRIM_TYPES.i32);
  }
  if (
    callee === "conj" ||
    callee === "conjf" ||
    callee === "__ms_complex_i" ||
    callee === "cexp" ||
    callee === "cexpf" ||
    callee === "clog" ||
    callee === "clogf" ||
    callee === "csin" ||
    callee === "csinf" ||
    callee === "ccos" ||
    callee === "ccosf" ||
    callee === "ctan" ||
    callee === "ctanf" ||
    callee === "csqrt" ||
    callee === "csqrtf" ||
    callee === "cpow" ||
    callee === "cpowf"
  ) {
    return registry.structs.get("struct __complex_f64") ?? PRIM_TYPES.f64;
  }
  if (callee === "creal" || callee === "cimag" || callee === "cabs" || callee === "carg") {
    return PRIM_TYPES.f64;
  }
  if (callee === "crealf" || callee === "cimagf" || callee === "cabsf" || callee === "cargf") {
    return PRIM_TYPES.f32;
  }
  if (
    callee === "labs" ||
    callee === "llabs" ||
    callee === "imaxabs" ||
    callee === "atol" ||
    callee === "atoll" ||
    callee === "strtol" ||
    callee === "strtoll" ||
    callee === "clock" ||
    callee === "time" ||
    callee === "lseek"
  ) {
    return PRIM_TYPES.i64;
  }
  if (callee === "htons" || callee === "ntohs") {
    return PRIM_TYPES.u16;
  }
  if (callee === "htonl" || callee === "ntohl") {
    return PRIM_TYPES.u32;
  }
  return PRIM_TYPES.i32;
}

function argTagForType(t: CTypeInfo): number {
  if (t.kind === "ptr" || t.kind === "array") return VM_ARG_TAG.PTR;
  if (t.kind === "prim") {
    if (isFloatPrim(t.prim)) return VM_ARG_TAG.F64;
    if (t.prim === "i64") return VM_ARG_TAG.I64;
    if (t.prim === "u64") return VM_ARG_TAG.U64;
    if (t.prim === "u32" || t.prim === "u16" || t.prim === "u8" || t.prim === "bool") return VM_ARG_TAG.U32;
  }
  return VM_ARG_TAG.I32;
}

export function compileCProgramToWasmBytecode(
  stmts: CStmt[],
  staticVars: ReadonlySet<string> = new Set(),
  entryFunctionName?: string,
): CompiledWasmCProgram {
  const registry = createInitialTypeRegistry(stmts);
  const f64Pool: number[] = [];
  const f64Map = new Map<string, number>();
  const i64Pool: bigint[] = [];
  const i64Map = new Map<bigint, number>();
  const rodataChunks: Uint8Array[] = [];
  const rodataMap = new Map<string, number>();
  let rodataSize = 0;

  const insns: number[] = [];
  const patchList: { pc: number; label: number }[] = [];
  let nextLabelId = 1;
  const labelPc = new Map<number, number>();

  const hostCallNames: string[] = ["__get_errno"];
  const hostCallMap = new Map<string, number>([["__get_errno", 0]]);
  const portNames: string[] = [];
  const portIdByName = new Map<string, number>();

  const dataBytes = new Uint8Array(VM_MEM.DATA_MAX);
  let dataCursor = 0;

  const globals: CompiledVarSymbol[] = [];
  const globalByName = new Map<string, CompiledVarSymbol>();
  const entryParamGlobals = new Map<string, CompiledVarSymbol>();
  const functions: CompiledFuncInfo[] = [];
  const funcByName = new Map<string, CompiledFuncInfo>();

  const getPortId = (portName: string): number => {
    const existing = portIdByName.get(portName);
    if (existing !== undefined) return existing;
    const id = portNames.length;
    portNames.push(portName);
    portIdByName.set(portName, id);
    return id;
  };

  const getHostCallId = (name: string): number => {
    const existing = hostCallMap.get(name);
    if (existing !== undefined) return existing;
    const id = hostCallNames.length;
    hostCallNames.push(name);
    hostCallMap.set(name, id);
    return id;
  };

  const internF64 = (val: number): number => {
    const key = Object.is(val, -0) ? "-0" : String(val);
    const existing = f64Map.get(key);
    if (existing !== undefined) return existing;
    const idx = f64Pool.length;
    f64Pool.push(val);
    f64Map.set(key, idx);
    return idx;
  };

  const internI64 = (val: bigint): number => {
    const existing = i64Map.get(val);
    if (existing !== undefined) return existing;
    const idx = i64Pool.length;
    i64Pool.push(val);
    i64Map.set(val, idx);
    return idx;
  };

  const internRodata = (strVal: string): number => {
    const bytes = unescapeCString(strVal);
    const key = Array.from(bytes).join(",");
    const existing = rodataMap.get(key);
    if (existing !== undefined) return existing;
    const offset = alignUp(rodataSize, 4);
    if (offset > rodataSize) {
      rodataChunks.push(new Uint8Array(offset - rodataSize));
    }
    rodataChunks.push(bytes);
    rodataSize = offset + bytes.length;
    rodataMap.set(key, offset);
    return offset;
  };

  const allocData = (size: number, align = 8): number => {
    const aligned = alignUp(dataCursor, align);
    const needed = Math.max(1, size);
    if (aligned + needed > dataBytes.length) {
      throw new Error(`C static/global data exceeded ${dataBytes.length} bytes`);
    }
    dataCursor = aligned + needed;
    return aligned;
  };

  const emit = (op: number, imm = 0): number => {
    const pc = insns.length >> 1;
    insns.push(op, imm | 0);
    return pc;
  };

  const newLabel = (): number => nextLabelId++;
  const bindLabel = (lbl: number): void => {
    labelPc.set(lbl, insns.length >> 1);
  };
  const emitJump = (op: number, lbl: number): number => {
    const pc = emit(op, 0);
    patchList.push({ pc, label: lbl });
    return pc;
  };

  // Pre-collect user functions so mutually recursive calls & function pointers work seamlessly.
  const funcStmts = stmts.filter((s): s is Extract<CStmt, { kind: "func" }> => s.kind === "func" && s.body.length > 0);
  const nonFuncStmts = stmts.filter((s) => s.kind !== "func");
  const hasImperativeTopLevel = nonFuncStmts.some(
    (s) =>
      s.kind !== "decl" &&
      s.kind !== "structDef" &&
      s.kind !== "enumDef" &&
      s.kind !== "typedef" &&
      s.kind !== "staticAssert",
  );
  const useTopLevelEntry = funcStmts.length === 0 || hasImperativeTopLevel;

  const entryFuncStmt = useTopLevelEntry
    ? undefined
    : ((entryFunctionName ? funcStmts.find((f) => f.name === entryFunctionName) : undefined) ??
      funcStmts.find((f) => f.name.toLowerCase() === "step") ??
      funcStmts.find((f) => f.name.toLowerCase() === "main") ??
      funcStmts[funcStmts.length - 1]);

  for (let i = 0; i < funcStmts.length; i++) {
    const f = funcStmts[i]!;
    let retType = resolveCType(registry, f.returnType);
    if (f.returnsFnPtr) {
      retType = makePtrType(retType, true);
    }
    const fnInfo: CompiledFuncInfo = {
      index: i,
      name: f.name,
      entryPc: 0,
      frameSize: 16,
      returnType: retType,
      isVariadic: f.isVariadic,
      stackParamCount: f.params.length + (retType.kind === "struct" ? 1 : 0),
      params: f.params.map((p) => ({
        name: p.name,
        type: resolveCType(registry, p.type, p.pointerDepth ?? (p.isPointer ? 1 : 0), p.isFunctionPointer),
        offset: 0,
      })),
      locals: [],
      stmtScopes: [],
    };
    functions.push(fnInfo);
    funcByName.set(f.name, fnInfo);
  }

  function effectivePrim(t: CTypeInfo): PrimKind {
    if (t.kind === "ptr" || t.kind === "array") return "u32";
    if (t.kind === "prim") {
      if (t.prim === "f32") return "f64";
      if (t.prim === "i8" || t.prim === "i16" || t.prim === "bool") return "i32";
      if (t.prim === "u8" || t.prim === "u16") return "u32";
      return t.prim;
    }
    return "i32";
  }

  function emitLoadType(t: CTypeInfo): void {
    if (t.kind === "ptr") {
      emit(VM_OP.LOAD_U32);
      return;
    }
    if (t.kind === "prim") {
      switch (t.prim) {
        case "i8":
          emit(VM_OP.LOAD_I8);
          return;
        case "u8":
        case "bool":
          emit(VM_OP.LOAD_U8);
          return;
        case "i16":
          emit(VM_OP.LOAD_I16);
          return;
        case "u16":
          emit(VM_OP.LOAD_U16);
          return;
        case "i32":
          emit(VM_OP.LOAD_I32);
          return;
        case "u32":
          emit(VM_OP.LOAD_U32);
          return;
        case "i64":
        case "u64":
          emit(VM_OP.LOAD_I64);
          return;
        case "f32":
          emit(VM_OP.LOAD_F32);
          return;
        case "f64":
          emit(VM_OP.LOAD_F64);
          return;
        case "void":
          emit(VM_OP.DROP);
          emit(VM_OP.PUSH_I32, 0);
          return;
      }
    }
  }

  function emitStoreType(t: CTypeInfo): void {
    if (t.kind === "ptr") {
      emit(VM_OP.STORE_I32);
      return;
    }
    if (t.kind === "prim") {
      switch (t.prim) {
        case "i8":
        case "u8":
        case "bool":
          emit(VM_OP.STORE_I8);
          return;
        case "i16":
        case "u16":
          emit(VM_OP.STORE_I16);
          return;
        case "i32":
        case "u32":
          emit(VM_OP.STORE_I32);
          return;
        case "i64":
        case "u64":
          emit(VM_OP.STORE_I64);
          return;
        case "f32":
          emit(VM_OP.STORE_F32);
          return;
        case "f64":
          emit(VM_OP.STORE_F64);
          return;
        case "void":
          emit(VM_OP.DROP);
          emit(VM_OP.DROP);
          return;
      }
    }
    if (t.kind === "struct") {
      emit(VM_OP.MEMCPY_IMM, t.size);
    }
  }

  function emitConvert(from: CTypeInfo, to: CTypeInfo): void {
    if (to.kind === "prim" && to.prim === "bool") {
      if (from.kind === "prim" && isFloatPrim(from.prim)) {
        emit(VM_OP.F64_TO_I64_S);
      }
      emit(VM_OP.TO_BOOL);
      return;
    }
    if (to.kind === "prim" && to.prim === "void") {
      emit(VM_OP.DROP);
      emit(VM_OP.PUSH_I32, 0);
      return;
    }

    const fromP = effectivePrim(from);
    const toTarget = to.kind === "prim" ? to.prim : "u32";

    // Step 1: normalize to { i32, u32, i64, u64, f64 }
    if (fromP === "f64") {
      if (toTarget === "i8" || toTarget === "i16" || toTarget === "i32") {
        emit(VM_OP.F64_TO_I32_S);
      } else if (toTarget === "u8" || toTarget === "u16" || toTarget === "u32") {
        emit(VM_OP.F64_TO_I32_U);
      } else if (toTarget === "i64") {
        emit(VM_OP.F64_TO_I64_S);
      } else if (toTarget === "u64") {
        emit(VM_OP.F64_TO_I64_U);
      } else if (toTarget === "f32") {
        emit(VM_OP.F64_TO_F32);
      }
    } else if (fromP === "i64" || fromP === "u64") {
      if (toTarget === "f64" || toTarget === "f32") {
        emit(fromP === "u64" ? VM_OP.I64_TO_F64_U : VM_OP.I64_TO_F64_S);
        if (toTarget === "f32") emit(VM_OP.F64_TO_F32);
      } else if (toTarget !== "i64" && toTarget !== "u64") {
        emit(VM_OP.I64_TO_I32);
      }
    } else {
      // i32 or u32 on stack
      if (toTarget === "f64" || toTarget === "f32") {
        emit(fromP === "u32" ? VM_OP.I32_TO_F64_U : VM_OP.I32_TO_F64_S);
        if (toTarget === "f32") emit(VM_OP.F64_TO_F32);
      } else if (toTarget === "i64" || toTarget === "u64") {
        emit(fromP === "u32" ? VM_OP.I32_TO_I64_U : VM_OP.I32_TO_I64_S);
      }
    }

    // Apply narrow integer truncation if explicit small target
    if (toTarget === "i8") emit(VM_OP.I32_TO_I8);
    else if (toTarget === "u8") emit(VM_OP.I32_TO_U8);
    else if (toTarget === "i16") emit(VM_OP.I32_TO_I16);
    else if (toTarget === "u16") emit(VM_OP.I32_TO_U16);
  }

  function commonArithType(a: CTypeInfo, b: CTypeInfo): CTypeInfo {
    const ap = a.kind === "prim" ? a.prim : "u32";
    const bp = b.kind === "prim" ? b.prim : "u32";
    if (ap === "f64" || bp === "f64") return PRIM_TYPES.f64;
    if (ap === "f32" || bp === "f32") return PRIM_TYPES.f32;
    if (ap === "u64" || bp === "u64") return PRIM_TYPES.u64;
    if (ap === "i64" || bp === "i64") return PRIM_TYPES.i64;
    if (ap === "u32" || bp === "u32") return PRIM_TYPES.u32;
    return PRIM_TYPES.i32;
  }

  function emitPushTruthiness(t: CTypeInfo): void {
    if (isComplexType(t)) {
      emit(VM_OP.DUP);
      emit(VM_OP.LOAD_F64);
      emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
      emit(VM_OP.F64_NE);
      emit(VM_OP.SWAP);
      emit(VM_OP.PUSH_I32, 8);
      emit(VM_OP.I32_ADD);
      emit(VM_OP.LOAD_F64);
      emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
      emit(VM_OP.F64_NE);
      emit(VM_OP.I32_OR);
      return;
    }
    if (t.kind === "prim" && isFloatPrim(t.prim)) {
      const idx = internF64(0.0);
      emit(VM_OP.PUSH_F64_POOL, idx);
      emit(VM_OP.F64_NE);
      return;
    }
    emit(VM_OP.TO_BOOL);
  }

  function isComplexType(t: CTypeInfo | undefined): boolean {
    return t?.kind === "struct" && t.name === "struct __complex_f64";
  }

  function resolveDeclAlignOverride(decl: {
    alignOverride?: number | undefined;
    alignOverrideType?: string | undefined;
  }): number {
    let align = decl.alignOverride ?? 1;
    if (decl.alignOverrideType) {
      align = Math.max(align, resolveCType(registry, decl.alignOverrideType).align);
    }
    return align;
  }

  function evalConstIntExpr(expr: CExpr | undefined, inferTypeFn?: (e: CExpr) => CTypeInfo): number | undefined {
    if (!expr) return undefined;
    switch (expr.kind) {
      case "number":
        return expr.value;
      case "boolean":
        return expr.value ? 1 : 0;
      case "var":
        return registry.enums.get(expr.name);
      case "sizeof": {
        if (expr.targetType) return resolveCType(registry, expr.targetType).size;
        if (expr.targetExpr?.kind === "string") return unescapeCString(expr.targetExpr.value).length;
        if (expr.targetExpr && inferTypeFn) return inferTypeFn(expr.targetExpr).size;
        return expr.fallbackSize ?? 4;
      }
      case "alignof": {
        if (expr.targetType) return resolveCType(registry, expr.targetType).align;
        if (expr.targetExpr && inferTypeFn) return inferTypeFn(expr.targetExpr).align;
        return 4;
      }
      case "cast":
        return evalConstIntExpr(expr.expr, inferTypeFn);
      case "unary": {
        const v = evalConstIntExpr(expr.expr, inferTypeFn);
        if (v === undefined) return undefined;
        switch (expr.op) {
          case "+":
            return v;
          case "-":
            return -v;
          case "~":
            return ~v;
          case "!":
            return v === 0 ? 1 : 0;
        }
        return undefined;
      }
      case "ternary": {
        const c = evalConstIntExpr(expr.cond, inferTypeFn);
        if (c === undefined) return undefined;
        return evalConstIntExpr(c !== 0 ? expr.thenExpr : expr.elseExpr, inferTypeFn);
      }
      case "binary": {
        const l = evalConstIntExpr(expr.left, inferTypeFn);
        if (expr.op === "&&") {
          if (l === 0) return 0;
          const r = evalConstIntExpr(expr.right, inferTypeFn);
          return l !== undefined && r !== undefined ? (l !== 0 && r !== 0 ? 1 : 0) : undefined;
        }
        if (expr.op === "||") {
          if (l !== undefined && l !== 0) return 1;
          const r = evalConstIntExpr(expr.right, inferTypeFn);
          return l !== undefined && r !== undefined ? (l !== 0 || r !== 0 ? 1 : 0) : undefined;
        }
        const r = evalConstIntExpr(expr.right, inferTypeFn);
        if (l === undefined || r === undefined) return undefined;
        switch (expr.op) {
          case "+":
            return l + r;
          case "-":
            return l - r;
          case "*":
            return l * r;
          case "/":
            return r !== 0 ? Math.trunc(l / r) : undefined;
          case "%":
            return r !== 0 ? Math.trunc(l % r) : undefined;
          case "<<":
            return l << r;
          case ">>":
            return l >> r;
          case "&":
            return l & r;
          case "|":
            return l | r;
          case "^":
            return l ^ r;
          case "==":
            return l === r ? 1 : 0;
          case "!=":
            return l !== r ? 1 : 0;
          case "<":
            return l < r ? 1 : 0;
          case "<=":
            return l <= r ? 1 : 0;
          case ">":
            return l > r ? 1 : 0;
          case ">=":
            return l >= r ? 1 : 0;
        }
        return undefined;
      }
      default:
        return undefined;
    }
  }

  // Helper to allocate a global variable cleanly once
  function ensureGlobalSymbol(
    name: string,
    type: CTypeInfo,
    opts?: {
      isStatic?: boolean;
      needsInitGuard?: boolean;
      isPointerParam?: boolean;
      pointeeType?: CTypeInfo;
      alignOverride?: number;
    },
  ): CompiledVarSymbol {
    const existing = globalByName.get(name);
    if (existing) return existing;
    const offset = allocData(type.size, Math.max(type.align, opts?.alignOverride ?? 1));
    const guardOffset = opts?.needsInitGuard ? allocData(1, 1) : undefined;
    const targetOffset =
      opts?.isPointerParam && opts.pointeeType ? allocData(Math.max(8, opts.pointeeType.size), 8) : undefined;
    const sym: CompiledVarSymbol = {
      name,
      storage: "global",
      offset,
      type,
      isStatic: opts?.isStatic,
      initGuardOffset: guardOffset,
      isPointerParam: opts?.isPointerParam,
      pointerTargetOffset: targetOffset,
      pointeeType: opts?.pointeeType,
    };
    globals.push(sym);
    globalByName.set(name, sym);
    return sym;
  }

  function resolveNumberLiteral(expr: Extract<CExpr, { kind: "number" }>): {
    value: number;
    bigVal?: bigint;
    type: CTypeInfo;
  } {
    const raw = expr.raw?.trim() ?? "";
    if (raw.startsWith("sizeof(")) {
      const inner = raw.slice(7, -1).trim();
      const resolved = resolveCType(registry, inner);
      return { value: resolved.size, type: PRIM_TYPES.u32 };
    }
    const lowerRaw = raw.toLowerCase();
    const isFloatLit =
      lowerRaw.includes(".") ||
      (lowerRaw.includes("e") && !lowerRaw.startsWith("0x")) ||
      (lowerRaw.endsWith("f") && !lowerRaw.startsWith("0x"));
    if (isFloatLit) {
      if (lowerRaw.endsWith("f") && !lowerRaw.startsWith("0x")) {
        return { value: Math.fround(expr.value), type: PRIM_TYPES.f32 };
      }
      return { value: expr.value, type: PRIM_TYPES.f64 };
    }
    const isLL = lowerRaw.includes("ll") || lowerRaw.endsWith("l");
    const isU = lowerRaw.includes("u");
    if (isLL || expr.value > 0xffffffff || expr.value < -2147483648) {
      try {
        const cleanDigits = raw.replace(/[uUlL]+$/g, "");
        if (cleanDigits) {
          const bv = BigInt(cleanDigits);
          return { value: expr.value, bigVal: bv, type: isU ? PRIM_TYPES.u64 : PRIM_TYPES.i64 };
        }
      } catch {}
    }
    if (isU) return { value: expr.value >>> 0, type: PRIM_TYPES.u32 };
    return { value: expr.value | 0, type: PRIM_TYPES.i32 };
  }

  interface CompileScope {
    parent?: CompileScope | undefined;
    vars: Map<string, CompiledVarSymbol>;
  }

  function compileFunctionContext(
    fnInfo: CompiledFuncInfo,
    bodyStmts: CStmt[],
    isEntryTrampoline: boolean,
    allowImplicitStateArrays: boolean,
    globalInits?: Extract<CStmt, { kind: "decl" }>[],
  ): void {
    let localCursor = 0;
    const allLocals: CompiledVarSymbol[] = [];
    const rootScope: CompileScope = { vars: new Map() };
    const gotoLabels = new Map<string, number>();
    const breakStack: number[] = [];
    const continueStack: number[] = [];

    const allocLocalSlot = (size: number, align: number): number => {
      localCursor = alignUp(localCursor, Math.max(1, align));
      const offset = localCursor;
      localCursor += Math.max(1, size);
      return offset;
    };

    // Reserve a 24-byte internal scratch region (bytes 0..7 update/setjmp scratch, 8..15 bitfield scratch, 16..23 64-bit bitfield scratch)
    const updateScratchOffset = allocLocalSlot(24, 8);
    const bfAddrScratchOffset = updateScratchOffset + 8;
    const bfTempScratchOffset = updateScratchOffset + 12;
    const bfTemp64Offset = updateScratchOffset + 16;
    let sretOffset: number | undefined;

    // Emit function prologue storing incoming arguments into stack locals
    fnInfo.entryPc = insns.length >> 1;
    if (!isEntryTrampoline) {
      if (fnInfo.returnType.kind === "struct") {
        sretOffset = allocLocalSlot(4, 4);
      }
      for (const p of fnInfo.params) {
        p.offset = allocLocalSlot(Math.max(4, p.type.size), Math.max(4, p.type.align));
        const pSym: CompiledVarSymbol = {
          name: p.name,
          storage: "local",
          offset: p.offset,
          type: p.type,
        };
        rootScope.vars.set(p.name, pSym);
        allLocals.push(pSym);
      }
      // Pop arguments in reverse order from operand stack
      for (let i = fnInfo.params.length - 1; i >= 0; i--) {
        const p = fnInfo.params[i]!;
        emit(VM_OP.LOCAL_ADDR, p.offset);
        emit(VM_OP.SWAP);
        if (p.type.kind === "struct") {
          emit(VM_OP.MEMCPY_IMM, p.type.size);
        } else {
          emitStoreType(p.type);
        }
      }
      if (sretOffset !== undefined) {
        emit(VM_OP.LOCAL_ADDR, sretOffset);
        emit(VM_OP.SWAP);
        emit(VM_OP.STORE_I32);
      }
    }

    const getGotoLabel = (name: string): number => {
      const existing = gotoLabels.get(name);
      if (existing !== undefined) return existing;
      const lbl = newLabel();
      gotoLabels.set(name, lbl);
      return lbl;
    };

    const lookupVar = (scope: CompileScope, name: string): CompiledVarSymbol | undefined => {
      let cur: CompileScope | undefined = scope;
      while (cur) {
        const found = cur.vars.get(name);
        if (found) return found;
        cur = cur.parent;
      }
      return globalByName.get(name);
    };

    const emitSymbolAddr = (sym: CompiledVarSymbol): void => {
      if (sym.storage === "local") {
        emit(VM_OP.LOCAL_ADDR, sym.offset);
      } else {
        emit(VM_OP.GLOBAL_ADDR, sym.offset);
      }
    };

    const visibleLocalsInScope = (scope: CompileScope): CompiledVarSymbol[] => {
      const list: CompiledVarSymbol[] = [];
      let cur: CompileScope | undefined = scope;
      while (cur) {
        for (const v of cur.vars.values()) {
          if (isScalarType(v.type)) list.push(v);
        }
        cur = cur.parent;
      }
      return list;
    };

    // Resolves type of an expression without emitting code (for sizeof(expr) & pointer math)
    function inferExprType(expr: CExpr, scope: CompileScope): CTypeInfo {
      switch (expr.kind) {
        case "number":
          return resolveNumberLiteral(expr).type;
        case "string":
          return makeArrayType(PRIM_TYPES.i8, unescapeCString(expr.value).length);
        case "boolean":
          return expr.isNull ? makePtrType(PRIM_TYPES.void) : PRIM_TYPES.bool;
        case "special":
          return expr.name === "FIRST_STEP" ? PRIM_TYPES.bool : PRIM_TYPES.f64;
        case "port":
          return PRIM_TYPES.f64;
        case "var": {
          if (expr.name === "__func__") {
            return makeArrayType(PRIM_TYPES.i8, fnInfo.name.length + 1);
          }
          const sym = lookupVar(scope, expr.name);
          if (sym) return sym.type;
          const fn = funcByName.get(expr.name);
          if (fn) return makePtrType(fn.returnType, true);
          if (registry.enums.has(expr.name)) return PRIM_TYPES.i32;
          const bc = BUILTIN_CONSTANTS[expr.name];
          if (bc) return PRIM_TYPES[bc.prim];
          return PRIM_TYPES.f64;
        }
        case "subscript": {
          if (!expr.baseExpr) {
            const sym = lookupVar(scope, expr.arrayName);
            if (!sym && allowImplicitStateArrays) {
              const lower = expr.arrayName.toLowerCase();
              if (lower === "statesreal" || lower === "storf" || lower === "s" || lower === "x") return PRIM_TYPES.f64;
              if (lower === "statesint" || lower === "stori") return PRIM_TYPES.i32;
            }
            if (sym) {
              if (sym.type.kind === "array") return sym.type.elem;
              if (sym.type.kind === "ptr") return sym.type.pointee;
            }
          } else {
            const bt = inferExprType(expr.baseExpr, scope);
            if (bt.kind === "array") return bt.elem;
            if (bt.kind === "ptr") return bt.pointee;
          }
          return PRIM_TYPES.f64;
        }
        case "member": {
          const ot = inferExprType(expr.object, scope);
          const structType = expr.isArrow && ot.kind === "ptr" ? ot.pointee : ot;
          if (structType.kind === "struct") {
            const field = structType.fields.get(expr.field);
            if (field) return field.type;
          }
          return PRIM_TYPES.i32;
        }
        case "deref": {
          const pt = inferExprType(expr.expr, scope);
          return pt.kind === "ptr" || pt.kind === "array" ? (pt.kind === "ptr" ? pt.pointee : pt.elem) : PRIM_TYPES.i32;
        }
        case "addressof": {
          const inner = expr.target
            ? inferExprType(expr.target, scope)
            : (lookupVar(scope, expr.varName)?.type ?? PRIM_TYPES.i32);
          return makePtrType(inner);
        }
        case "cast":
          return resolveCType(registry, expr.targetType);
        case "sizeof":
          return PRIM_TYPES.u32;
        case "unary":
          if (expr.op === "!") return PRIM_TYPES.i32;
          return inferExprType(expr.expr, scope);
        case "update":
          return inferExprType(expr.target, scope);
        case "ternary": {
          const tt = inferExprType(expr.thenExpr, scope);
          const et = inferExprType(expr.elseExpr, scope);
          if (isComplexType(tt)) return tt;
          if (isComplexType(et)) return et;
          if (tt.kind === "ptr") return tt;
          if (et.kind === "ptr") return et;
          return commonArithType(tt, et);
        }
        case "binary": {
          if (["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(expr.op)) return PRIM_TYPES.i32;
          const lt = inferExprType(expr.left, scope);
          const rt = inferExprType(expr.right, scope);
          if (isComplexType(lt)) return lt;
          if (isComplexType(rt)) return rt;
          const lDecayed = lt.kind === "array" ? makePtrType(lt.elem) : lt;
          const rDecayed = rt.kind === "array" ? makePtrType(rt.elem) : rt;
          if (expr.op === "+" && isPointerType(lDecayed)) return lDecayed;
          if (expr.op === "+" && isPointerType(rDecayed)) return rDecayed;
          if (expr.op === "-" && isPointerType(lDecayed) && !isPointerType(rDecayed)) return lDecayed;
          if (expr.op === "-" && isPointerType(lDecayed) && isPointerType(rDecayed)) return PRIM_TYPES.i32;
          return commonArithType(lt, rt);
        }
        case "compoundLiteral": {
          const ct = resolveCType(registry, expr.targetType);
          if (ct.kind === "array" && ct.length === 0) {
            const count = expr.initItems?.length ?? 0;
            return makeArrayType(ct.elem, Math.max(1, count));
          }
          return ct;
        }
        case "assignExpr":
          return inferExprType(expr.target, scope);
        case "comma":
          return expr.exprs.length > 0 ? inferExprType(expr.exprs[expr.exprs.length - 1]!, scope) : PRIM_TYPES.i32;
        case "alignof":
          return PRIM_TYPES.u32;
        case "generic": {
          const chosen = selectGenericAssociation(expr, scope);
          return chosen ? inferExprType(chosen, scope) : PRIM_TYPES.i32;
        }
        case "math":
          return getStdlibReturnType(expr.func, [], registry);
        case "call": {
          if (expr.callee === "__ms_va_arg") {
            if (expr.args[1]) {
              const pt = inferExprType(expr.args[1], scope);
              return pt.kind === "ptr" ? pt.pointee : pt;
            }
            return PRIM_TYPES.i32;
          }
          if (expr.callee === "setjmp") return PRIM_TYPES.i32;
          if (expr.callee === "longjmp" || expr.callee === "__ms_va_start" || expr.callee === "__ms_va_end") {
            return PRIM_TYPES.void;
          }
          const fn = funcByName.get(expr.callee);
          if (fn) return fn.returnType;
          const varSym = lookupVar(scope, expr.callee);
          if (varSym && varSym.type.kind === "ptr" && varSym.type.isFnPtr) return varSym.type.pointee;
          return getStdlibReturnType(
            expr.callee,
            expr.args.map((a) => inferExprType(a, scope)),
            registry,
          );
        }
        case "indirectCall": {
          const ct = inferExprType(expr.calleeExpr, scope);
          if (ct.kind === "ptr") {
            if (ct.pointee.kind === "ptr") return ct.pointee.pointee;
            return ct.pointee;
          }
          return PRIM_TYPES.f64;
        }
      }
    }

    function containsSetjmp(e: CExpr): boolean {
      switch (e.kind) {
        case "call":
          if (e.callee === "setjmp") return true;
          return e.args.some(containsSetjmp);
        case "binary":
          return containsSetjmp(e.left) || containsSetjmp(e.right);
        case "ternary":
          return containsSetjmp(e.cond) || containsSetjmp(e.thenExpr) || containsSetjmp(e.elseExpr);
        case "unary":
        case "cast":
        case "deref":
          return containsSetjmp(e.expr);
        case "assignExpr":
          return containsSetjmp(e.value) || containsSetjmp(e.target);
        case "subscript":
          return containsSetjmp(e.indexExpr) || (e.baseExpr ? containsSetjmp(e.baseExpr) : false);
        case "member":
          return containsSetjmp(e.object);
        case "indirectCall":
          return containsSetjmp(e.calleeExpr) || e.args.some(containsSetjmp);
        case "comma":
          return e.exprs.some(containsSetjmp);
        case "generic":
          return e.associations.some((a) => containsSetjmp(a.expr));
        default:
          return false;
      }
    }

    function cTypesMatchGeneric(a: CTypeInfo, b: CTypeInfo): boolean {
      const da = a.kind === "array" ? makePtrType(a.elem) : a;
      const db = b.kind === "array" ? makePtrType(b.elem) : b;
      if (da.kind !== db.kind) return false;
      if (da.kind === "prim" && db.kind === "prim") return da.prim === db.prim;
      if (da.kind === "ptr" && db.kind === "ptr") return cTypesMatchGeneric(da.pointee, db.pointee);
      if (da.kind === "struct" && db.kind === "struct") return da.name === db.name;
      return false;
    }

    function selectGenericAssociation(
      expr: Extract<CExpr, { kind: "generic" }>,
      scope: CompileScope,
    ): CExpr | undefined {
      const ctrlT = inferExprType(expr.controlExpr, scope);
      let defExpr: CExpr | undefined;
      for (const assoc of expr.associations) {
        if (assoc.isDefault) {
          if (!defExpr) defExpr = assoc.expr;
          continue;
        }
        if (assoc.typeName) {
          const candT = resolveCType(registry, assoc.typeName);
          if (cTypesMatchGeneric(ctrlT, candT)) return assoc.expr;
        }
      }
      return defExpr ?? expr.associations[0]?.expr;
    }

    function resolveMemberField(expr: CExpr, scope: CompileScope): CStructFieldLayout | undefined {
      if (expr.kind !== "member") return undefined;
      const ot = inferExprType(expr.object, scope);
      const structType = expr.isArrow && ot.kind === "ptr" ? ot.pointee : ot;
      if (structType.kind === "struct") {
        return structType.fields.get(expr.field);
      }
      return undefined;
    }

    function compileLValueAddr(expr: CExpr, scope: CompileScope): CTypeInfo | null {
      switch (expr.kind) {
        case "var": {
          let sym = lookupVar(scope, expr.name);
          if (!sym) {
            if (isEntryTrampoline) {
              sym = ensureGlobalSymbol(expr.name, PRIM_TYPES.f64);
            } else {
              return null;
            }
          }
          emitSymbolAddr(sym);
          return sym.type;
        }
        case "deref": {
          const ptrType = compileExpr(expr.expr, scope);
          if (ptrType.kind === "ptr") return ptrType.pointee;
          if (ptrType.kind === "array") return ptrType.elem;
          return PRIM_TYPES.i32;
        }
        case "compoundLiteral": {
          return compileCompoundLiteralAddr(expr, scope);
        }
        case "call":
        case "indirectCall": {
          return compileExpr(expr, scope);
        }
        case "binary":
        case "unary":
        case "cast":
        case "ternary":
        case "assignExpr":
        case "comma": {
          if (isComplexType(inferExprType(expr, scope))) {
            return compileExpr(expr, scope);
          }
          return null;
        }
        case "member": {
          let baseType: CTypeInfo | null;
          if (expr.isArrow) {
            const pt = compileExpr(expr.object, scope);
            baseType = pt.kind === "ptr" ? pt.pointee : pt;
          } else {
            baseType = compileLValueAddr(expr.object, scope);
          }
          if (baseType && baseType.kind === "struct") {
            const field = baseType.fields.get(expr.field);
            if (field) {
              if (field.offset > 0) {
                emit(VM_OP.PUSH_I32, field.offset);
                emit(VM_OP.I32_ADD);
              }
              return field.type;
            }
          }
          return PRIM_TYPES.i32;
        }
        case "subscript": {
          let baseType: CTypeInfo | null = null;
          if (expr.baseExpr) {
            const bt = inferExprType(expr.baseExpr, scope);
            if (bt.kind === "array") {
              baseType = compileLValueAddr(expr.baseExpr, scope);
            } else {
              baseType = compileExpr(expr.baseExpr, scope);
            }
          } else {
            const sym = lookupVar(scope, expr.arrayName);
            if (!sym) return null;
            if (sym.type.kind === "array") {
              emitSymbolAddr(sym);
              baseType = sym.type;
            } else {
              emitSymbolAddr(sym);
              emitLoadType(sym.type);
              baseType = sym.type;
            }
          }
          const elemType =
            baseType?.kind === "array" ? baseType.elem : baseType?.kind === "ptr" ? baseType.pointee : PRIM_TYPES.f64;
          const idxType = compileExpr(expr.indexExpr, scope);
          emitConvert(idxType, PRIM_TYPES.i32);
          if (elemType.size !== 1) {
            emit(VM_OP.PUSH_I32, elemType.size);
            emit(VM_OP.I32_MUL);
          }
          emit(VM_OP.I32_ADD);
          return elemType;
        }
        default:
          return null;
      }
    }

    type CAssignOp = "=" | "+=" | "-=" | "*=" | "/=" | "%=" | "&=" | "|=" | "^=" | "<<=" | ">>=";

    function emitBitfieldExtractFromWord(bitOffset: number, bitWidth: number, isSigned: boolean): void {
      if (bitOffset > 0) {
        emit(VM_OP.PUSH_I32, bitOffset);
        emit(VM_OP.I32_SHR_U);
      }
      if (bitWidth < 32) {
        const mask = ((1 << bitWidth) - 1) >>> 0;
        emit(VM_OP.PUSH_I32, mask | 0);
        emit(VM_OP.I32_AND);
        if (isSigned) {
          const shift = 32 - bitWidth;
          emit(VM_OP.PUSH_I32, shift);
          emit(VM_OP.I32_SHL);
          emit(VM_OP.PUSH_I32, shift);
          emit(VM_OP.I32_SHR_S);
        }
      }
    }

    function emitBitfieldExtractFrom64(bitOffset: number, bitWidth: number, isSigned: boolean): void {
      if (bitOffset > 0) {
        emit(VM_OP.PUSH_I64_POOL, internI64(BigInt(bitOffset)));
        emit(VM_OP.I64_SHR_U);
      }
      if (bitWidth < 64) {
        const mask = (1n << BigInt(bitWidth)) - 1n;
        emit(VM_OP.PUSH_I64_POOL, internI64(BigInt.asIntN(64, mask)));
        emit(VM_OP.I64_AND);
        if (isSigned) {
          const shift = BigInt(64 - bitWidth);
          emit(VM_OP.PUSH_I64_POOL, internI64(shift));
          emit(VM_OP.I64_SHL);
          emit(VM_OP.PUSH_I64_POOL, internI64(shift));
          emit(VM_OP.I64_SHR_S);
        }
      }
    }

    function compileBitfieldAssign(
      addrEmitter: () => CTypeInfo | null,
      field: CStructFieldLayout,
      op: CAssignOp,
      rhsExpr: CExpr,
      scope: CompileScope,
      keepValue: boolean,
    ): CTypeInfo {
      const bitOffset = field.bitOffset ?? 0;
      const bitWidth = field.bitWidth ?? 32;
      const isSigned = field.isSignedBitfield ?? false;
      const is64 = Boolean(field.is64Bitfield) || bitWidth > 32;

      if (is64) {
        const rawMask64 = bitWidth >= 64 ? 0xffffffffffffffffn : (1n << BigInt(bitWidth)) - 1n;
        const shiftedClearMask64 = BigInt.asIntN(64, ~((rawMask64 << BigInt(bitOffset)) & 0xffffffffffffffffn));
        const bf64Type = isSigned ? PRIM_TYPES.i64 : PRIM_TYPES.u64;

        // Evaluate address and stash in bfAddrScratchOffset
        addrEmitter();
        emit(VM_OP.LOCAL_ADDR, bfAddrScratchOffset);
        emit(VM_OP.SWAP);
        emit(VM_OP.STORE_I32);

        // Load current 64-bit storage unit and stash in bfTemp64Offset
        emit(VM_OP.LOCAL_ADDR, bfAddrScratchOffset);
        emit(VM_OP.LOAD_U32);
        emit(VM_OP.LOAD_I64);
        emit(VM_OP.LOCAL_ADDR, bfTemp64Offset);
        emit(VM_OP.SWAP);
        emit(VM_OP.STORE_I64);

        if (op === "=") {
          const rt = compileExpr(rhsExpr, scope);
          emitConvert(rt, bf64Type);
        } else {
          emit(VM_OP.LOCAL_ADDR, bfTemp64Offset);
          emit(VM_OP.LOAD_I64);
          emitBitfieldExtractFrom64(bitOffset, bitWidth, isSigned);
          const rt = compileExpr(rhsExpr, scope);
          emitConvert(rt, bf64Type);
          switch (op) {
            case "+=":
              emit(VM_OP.I64_ADD);
              break;
            case "-=":
              emit(VM_OP.I64_SUB);
              break;
            case "*=":
              emit(VM_OP.I64_MUL);
              break;
            case "/=":
              emit(isSigned ? VM_OP.I64_DIV_S : VM_OP.I64_DIV_U);
              break;
            case "%=":
              emit(isSigned ? VM_OP.I64_REM_S : VM_OP.I64_REM_U);
              break;
            case "&=":
              emit(VM_OP.I64_AND);
              break;
            case "|=":
              emit(VM_OP.I64_OR);
              break;
            case "^=":
              emit(VM_OP.I64_XOR);
              break;
            case "<<=":
              emit(VM_OP.I64_SHL);
              break;
            case ">>=":
              emit(isSigned ? VM_OP.I64_SHR_S : VM_OP.I64_SHR_U);
              break;
          }
        }

        if (bitWidth < 64) {
          emit(VM_OP.PUSH_I64_POOL, internI64(BigInt.asIntN(64, rawMask64)));
          emit(VM_OP.I64_AND);
        }
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emit(VM_OP.SWAP);
        emit(VM_OP.STORE_I64);

        emit(VM_OP.LOCAL_ADDR, bfAddrScratchOffset);
        emit(VM_OP.LOAD_U32);
        emit(VM_OP.LOCAL_ADDR, bfTemp64Offset);
        emit(VM_OP.LOAD_I64);
        emit(VM_OP.PUSH_I64_POOL, internI64(shiftedClearMask64));
        emit(VM_OP.I64_AND);
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emit(VM_OP.LOAD_I64);
        if (bitOffset > 0) {
          emit(VM_OP.PUSH_I64_POOL, internI64(BigInt(bitOffset)));
          emit(VM_OP.I64_SHL);
        }
        emit(VM_OP.I64_OR);
        emit(VM_OP.STORE_I64);

        if (keepValue) {
          emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
          emit(VM_OP.LOAD_I64);
          emitBitfieldExtractFrom64(0, bitWidth, isSigned);
        }
        return bf64Type;
      }

      const rawMask = bitWidth >= 32 ? -1 : ((1 << bitWidth) - 1) | 0;
      const shiftedClearMask = ~(((rawMask >>> 0) << bitOffset) >>> 0) | 0;

      // Evaluate address and stash in bfAddrScratchOffset
      addrEmitter();
      emit(VM_OP.LOCAL_ADDR, bfAddrScratchOffset);
      emit(VM_OP.SWAP);
      emit(VM_OP.STORE_I32);

      // Load current storage unit word and stash in bfTempScratchOffset
      emit(VM_OP.LOCAL_ADDR, bfAddrScratchOffset);
      emit(VM_OP.LOAD_U32);
      emit(VM_OP.LOAD_U32);
      emit(VM_OP.LOCAL_ADDR, bfTempScratchOffset);
      emit(VM_OP.SWAP);
      emit(VM_OP.STORE_I32);

      if (op === "=") {
        const rt = compileExpr(rhsExpr, scope);
        emitConvert(rt, PRIM_TYPES.i32);
      } else {
        emit(VM_OP.LOCAL_ADDR, bfTempScratchOffset);
        emit(VM_OP.LOAD_U32);
        emitBitfieldExtractFromWord(bitOffset, bitWidth, isSigned);
        const rt = compileExpr(rhsExpr, scope);
        emitConvert(rt, PRIM_TYPES.i32);
        switch (op) {
          case "+=":
            emit(VM_OP.I32_ADD);
            break;
          case "-=":
            emit(VM_OP.I32_SUB);
            break;
          case "*=":
            emit(VM_OP.I32_MUL);
            break;
          case "/=":
            emit(isSigned ? VM_OP.I32_DIV_S : VM_OP.I32_DIV_U);
            break;
          case "%=":
            emit(isSigned ? VM_OP.I32_REM_S : VM_OP.I32_REM_U);
            break;
          case "&=":
            emit(VM_OP.I32_AND);
            break;
          case "|=":
            emit(VM_OP.I32_OR);
            break;
          case "^=":
            emit(VM_OP.I32_XOR);
            break;
          case "<<=":
            emit(VM_OP.I32_SHL);
            break;
          case ">>=":
            emit(isSigned ? VM_OP.I32_SHR_S : VM_OP.I32_SHR_U);
            break;
        }
      }

      // Normalize new value to bitfield width
      if (bitWidth < 32) {
        emit(VM_OP.PUSH_I32, rawMask);
        emit(VM_OP.I32_AND);
      }
      // Save raw field bits in updateScratchOffset (+0)
      emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
      emit(VM_OP.SWAP);
      emit(VM_OP.STORE_I32);

      // Write combined word to [bfAddrScratchOffset]
      emit(VM_OP.LOCAL_ADDR, bfAddrScratchOffset);
      emit(VM_OP.LOAD_U32);
      emit(VM_OP.LOCAL_ADDR, bfTempScratchOffset);
      emit(VM_OP.LOAD_U32);
      emit(VM_OP.PUSH_I32, shiftedClearMask);
      emit(VM_OP.I32_AND);
      emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
      emit(VM_OP.LOAD_U32);
      if (bitOffset > 0) {
        emit(VM_OP.PUSH_I32, bitOffset);
        emit(VM_OP.I32_SHL);
      }
      emit(VM_OP.I32_OR);
      emit(VM_OP.STORE_I32);

      if (keepValue) {
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emit(VM_OP.LOAD_U32);
        emitBitfieldExtractFromWord(0, bitWidth, isSigned);
      }
      return isSigned ? PRIM_TYPES.i32 : PRIM_TYPES.u32;
    }

    function emitStoreComplexParts(emitDstAddr: () => void, reSlot: number, imSlot: number): void {
      emitDstAddr();
      emit(VM_OP.LOCAL_ADDR, reSlot);
      emit(VM_OP.LOAD_F64);
      emit(VM_OP.STORE_F64);
      emitDstAddr();
      emit(VM_OP.PUSH_I32, 8);
      emit(VM_OP.I32_ADD);
      emit(VM_OP.LOCAL_ADDR, imSlot);
      emit(VM_OP.LOAD_F64);
      emit(VM_OP.STORE_F64);
    }

    function emitLoadComplexFromExpr(expr: CExpr, scope: CompileScope, reSlot: number, imSlot: number): void {
      const t = compileExpr(expr, scope);
      if (isComplexType(t)) {
        const ptrSlot = allocLocalSlot(4, 4);
        emit(VM_OP.LOCAL_ADDR, ptrSlot);
        emit(VM_OP.SWAP);
        emit(VM_OP.STORE_I32);
        emit(VM_OP.LOCAL_ADDR, reSlot);
        emit(VM_OP.LOCAL_ADDR, ptrSlot);
        emit(VM_OP.LOAD_U32);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.STORE_F64);
        emit(VM_OP.LOCAL_ADDR, imSlot);
        emit(VM_OP.LOCAL_ADDR, ptrSlot);
        emit(VM_OP.LOAD_U32);
        emit(VM_OP.PUSH_I32, 8);
        emit(VM_OP.I32_ADD);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.STORE_F64);
      } else {
        emitConvert(t, PRIM_TYPES.f64);
        emit(VM_OP.LOCAL_ADDR, reSlot);
        emit(VM_OP.SWAP);
        emit(VM_OP.STORE_F64);
        emit(VM_OP.LOCAL_ADDR, imSlot);
        emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
        emit(VM_OP.STORE_F64);
      }
    }

    function emitComplexArithIntoAddr(
      emitDstAddr: () => void,
      op: "+" | "-" | "*" | "/",
      arSlot: number,
      aiSlot: number,
      brSlot: number,
      biSlot: number,
    ): void {
      const rrSlot = allocLocalSlot(8, 8);
      const riSlot = allocLocalSlot(8, 8);
      if (op === "+" || op === "-") {
        const fOp = op === "+" ? VM_OP.F64_ADD : VM_OP.F64_SUB;
        emit(VM_OP.LOCAL_ADDR, rrSlot);
        emit(VM_OP.LOCAL_ADDR, arSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.LOCAL_ADDR, brSlot);
        emit(VM_OP.LOAD_F64);
        emit(fOp);
        emit(VM_OP.STORE_F64);
        emit(VM_OP.LOCAL_ADDR, riSlot);
        emit(VM_OP.LOCAL_ADDR, aiSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.LOCAL_ADDR, biSlot);
        emit(VM_OP.LOAD_F64);
        emit(fOp);
        emit(VM_OP.STORE_F64);
      } else if (op === "*") {
        emit(VM_OP.LOCAL_ADDR, rrSlot);
        emit(VM_OP.LOCAL_ADDR, arSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.LOCAL_ADDR, brSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.F64_MUL);
        emit(VM_OP.LOCAL_ADDR, aiSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.LOCAL_ADDR, biSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.F64_MUL);
        emit(VM_OP.F64_SUB);
        emit(VM_OP.STORE_F64);
        emit(VM_OP.LOCAL_ADDR, riSlot);
        emit(VM_OP.LOCAL_ADDR, arSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.LOCAL_ADDR, biSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.F64_MUL);
        emit(VM_OP.LOCAL_ADDR, aiSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.LOCAL_ADDR, brSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.F64_MUL);
        emit(VM_OP.F64_ADD);
        emit(VM_OP.STORE_F64);
      } else {
        const denomSlot = allocLocalSlot(8, 8);
        emit(VM_OP.LOCAL_ADDR, denomSlot);
        emit(VM_OP.LOCAL_ADDR, brSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.LOCAL_ADDR, brSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.F64_MUL);
        emit(VM_OP.LOCAL_ADDR, biSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.LOCAL_ADDR, biSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.F64_MUL);
        emit(VM_OP.F64_ADD);
        emit(VM_OP.STORE_F64);

        emit(VM_OP.LOCAL_ADDR, rrSlot);
        emit(VM_OP.LOCAL_ADDR, arSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.LOCAL_ADDR, brSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.F64_MUL);
        emit(VM_OP.LOCAL_ADDR, aiSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.LOCAL_ADDR, biSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.F64_MUL);
        emit(VM_OP.F64_ADD);
        emit(VM_OP.LOCAL_ADDR, denomSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.F64_DIV);
        emit(VM_OP.STORE_F64);

        emit(VM_OP.LOCAL_ADDR, riSlot);
        emit(VM_OP.LOCAL_ADDR, aiSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.LOCAL_ADDR, brSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.F64_MUL);
        emit(VM_OP.LOCAL_ADDR, arSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.LOCAL_ADDR, biSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.F64_MUL);
        emit(VM_OP.F64_SUB);
        emit(VM_OP.LOCAL_ADDR, denomSlot);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.F64_DIV);
        emit(VM_OP.STORE_F64);
      }
      emitStoreComplexParts(emitDstAddr, rrSlot, riSlot);
    }

    function compileAssignToAddress(
      addrEmitter: () => CTypeInfo | null,
      op: CAssignOp,
      rhsExpr: CExpr,
      scope: CompileScope,
      keepValue = false,
      targetField?: CStructFieldLayout,
    ): CTypeInfo {
      if (targetField && targetField.bitWidth !== undefined) {
        return compileBitfieldAssign(addrEmitter, targetField, op, rhsExpr, scope, keepValue);
      }

      if (op === "=" && containsSetjmp(rhsExpr)) {
        // Evaluate setjmp RHS with empty operand stack before pushing LHS address
        const rhsType = compileExpr(rhsExpr, scope);
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emit(VM_OP.SWAP);
        emitStoreType(rhsType);
        const targetType = addrEmitter();
        if (!targetType) {
          if (keepValue) emit(VM_OP.PUSH_I32, 0);
          return PRIM_TYPES.i32;
        }
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emitLoadType(rhsType);
        emitConvert(rhsType, targetType);
        emitStoreType(targetType);
        if (keepValue) {
          emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
          emitLoadType(rhsType);
          emitConvert(rhsType, targetType);
        }
        return targetType;
      }

      const targetType = addrEmitter();
      if (!targetType) {
        if (keepValue) emit(VM_OP.PUSH_I32, 0);
        return PRIM_TYPES.i32;
      }

      if (op === "=" && targetType.kind === "struct") {
        if (isComplexType(targetType) && !isComplexType(inferExprType(rhsExpr, scope))) {
          const dstPtrSlot = allocLocalSlot(4, 4);
          emit(VM_OP.LOCAL_ADDR, dstPtrSlot);
          emit(VM_OP.SWAP);
          emit(VM_OP.STORE_I32);
          const rt = compileExpr(rhsExpr, scope);
          emitConvert(rt, PRIM_TYPES.f64);
          emit(VM_OP.LOCAL_ADDR, dstPtrSlot);
          emit(VM_OP.LOAD_U32);
          emit(VM_OP.SWAP);
          emit(VM_OP.STORE_F64);
          emit(VM_OP.LOCAL_ADDR, dstPtrSlot);
          emit(VM_OP.LOAD_U32);
          emit(VM_OP.PUSH_I32, 8);
          emit(VM_OP.I32_ADD);
          emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
          emit(VM_OP.STORE_F64);
          if (keepValue) {
            emit(VM_OP.LOCAL_ADDR, dstPtrSlot);
            emit(VM_OP.LOAD_U32);
          }
          return targetType;
        }
        // Struct/union copy by value
        if (keepValue) {
          emit(VM_OP.DUP);
          emit(VM_OP.LOCAL_ADDR, bfAddrScratchOffset);
          emit(VM_OP.SWAP);
          emit(VM_OP.STORE_I32);
        }
        const srcType = compileLValueAddr(rhsExpr, scope);
        if (srcType) {
          emit(VM_OP.MEMCPY_IMM, targetType.size);
        } else {
          emit(VM_OP.DROP);
        }
        if (keepValue) {
          emit(VM_OP.LOCAL_ADDR, bfAddrScratchOffset);
          emit(VM_OP.LOAD_U32);
        }
        return targetType;
      }

      if (isComplexType(targetType) && (op === "+=" || op === "-=" || op === "*=" || op === "/=")) {
        const dstPtrSlot = allocLocalSlot(4, 4);
        const arSlot = allocLocalSlot(8, 8);
        const aiSlot = allocLocalSlot(8, 8);
        const brSlot = allocLocalSlot(8, 8);
        const biSlot = allocLocalSlot(8, 8);
        emit(VM_OP.LOCAL_ADDR, dstPtrSlot);
        emit(VM_OP.SWAP);
        emit(VM_OP.STORE_I32);
        emit(VM_OP.LOCAL_ADDR, arSlot);
        emit(VM_OP.LOCAL_ADDR, dstPtrSlot);
        emit(VM_OP.LOAD_U32);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.STORE_F64);
        emit(VM_OP.LOCAL_ADDR, aiSlot);
        emit(VM_OP.LOCAL_ADDR, dstPtrSlot);
        emit(VM_OP.LOAD_U32);
        emit(VM_OP.PUSH_I32, 8);
        emit(VM_OP.I32_ADD);
        emit(VM_OP.LOAD_F64);
        emit(VM_OP.STORE_F64);
        emitLoadComplexFromExpr(rhsExpr, scope, brSlot, biSlot);
        emitComplexArithIntoAddr(
          () => {
            emit(VM_OP.LOCAL_ADDR, dstPtrSlot);
            emit(VM_OP.LOAD_U32);
          },
          op.slice(0, 1) as "+" | "-" | "*" | "/",
          arSlot,
          aiSlot,
          brSlot,
          biSlot,
        );
        if (keepValue) {
          emit(VM_OP.LOCAL_ADDR, dstPtrSlot);
          emit(VM_OP.LOAD_U32);
        }
        return targetType;
      }

      if (op === "=") {
        const rhsType = compileExpr(rhsExpr, scope);
        emitConvert(rhsType, targetType);
        if (keepValue) {
          emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
          emit(VM_OP.SWAP);
          emitStoreType(targetType);
          emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
          emitLoadType(targetType);
          emitStoreType(targetType);
          emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
          emitLoadType(targetType);
        } else {
          emitStoreType(targetType);
        }
        return targetType;
      }

      // Compound assignment: +=, -=, *=, /=, %=, &=, |=, ^=, <<=, >>=
      emit(VM_OP.DUP);
      emitLoadType(targetType);

      const rhsType = compileExpr(rhsExpr, scope);
      if (targetType.kind === "ptr" && (op === "+=" || op === "-=")) {
        emitConvert(rhsType, PRIM_TYPES.i32);
        const stride = Math.max(1, targetType.pointee.size);
        if (stride !== 1) {
          emit(VM_OP.PUSH_I32, stride);
          emit(VM_OP.I32_MUL);
        }
        emit(op === "+=" ? VM_OP.I32_ADD : VM_OP.I32_SUB);
        if (keepValue) {
          emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
          emit(VM_OP.SWAP);
          emitStoreType(targetType);
          emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
          emitLoadType(targetType);
          emitStoreType(targetType);
          emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
          emitLoadType(targetType);
        } else {
          emitStoreType(targetType);
        }
        return targetType;
      }

      const workType = commonArithType(targetType, rhsType);
      // Convert left value to workType (swap/store or convert rhs)
      if (effectivePrim(targetType) !== effectivePrim(workType)) {
        // Re-order: stash rhs in scratch, convert left, reload rhs
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emit(VM_OP.SWAP);
        emitStoreType(rhsType);
        emitConvert(targetType, workType);
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emitLoadType(rhsType);
        emitConvert(rhsType, workType);
      } else {
        emitConvert(rhsType, workType);
      }

      const wp = effectivePrim(workType);
      if (wp === "f64") {
        emit(op === "+=" ? VM_OP.F64_ADD : op === "-=" ? VM_OP.F64_SUB : op === "*=" ? VM_OP.F64_MUL : VM_OP.F64_DIV);
      } else if (wp === "i64" || wp === "u64") {
        const u = wp === "u64";
        switch (op) {
          case "+=":
            emit(VM_OP.I64_ADD);
            break;
          case "-=":
            emit(VM_OP.I64_SUB);
            break;
          case "*=":
            emit(VM_OP.I64_MUL);
            break;
          case "/=":
            emit(u ? VM_OP.I64_DIV_U : VM_OP.I64_DIV_S);
            break;
          case "%=":
            emit(u ? VM_OP.I64_REM_U : VM_OP.I64_REM_S);
            break;
          case "&=":
            emit(VM_OP.I64_AND);
            break;
          case "|=":
            emit(VM_OP.I64_OR);
            break;
          case "^=":
            emit(VM_OP.I64_XOR);
            break;
          case "<<=":
            emit(VM_OP.I64_SHL);
            break;
          case ">>=":
            emit(u ? VM_OP.I64_SHR_U : VM_OP.I64_SHR_S);
            break;
        }
      } else {
        const u = wp === "u32";
        switch (op) {
          case "+=":
            emit(VM_OP.I32_ADD);
            break;
          case "-=":
            emit(VM_OP.I32_SUB);
            break;
          case "*=":
            emit(VM_OP.I32_MUL);
            break;
          case "/=":
            emit(u ? VM_OP.I32_DIV_U : VM_OP.I32_DIV_S);
            break;
          case "%=":
            emit(u ? VM_OP.I32_REM_U : VM_OP.I32_REM_S);
            break;
          case "&=":
            emit(VM_OP.I32_AND);
            break;
          case "|=":
            emit(VM_OP.I32_OR);
            break;
          case "^=":
            emit(VM_OP.I32_XOR);
            break;
          case "<<=":
            emit(VM_OP.I32_SHL);
            break;
          case ">>=":
            emit(u ? VM_OP.I32_SHR_U : VM_OP.I32_SHR_S);
            break;
        }
      }
      emitConvert(workType, targetType);
      if (keepValue) {
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emit(VM_OP.SWAP);
        emitStoreType(targetType);
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emitLoadType(targetType);
        emitStoreType(targetType);
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emitLoadType(targetType);
      } else {
        emitStoreType(targetType);
      }
      return targetType;
    }

    interface InitLeafSlot {
      offset: number;
      type: CTypeInfo;
      bitOffset?: number | undefined;
      bitWidth?: number | undefined;
      isSignedBitfield?: boolean | undefined;
      is64Bitfield?: boolean | undefined;
    }

    function collectInitLeafSlots(t: CTypeInfo, baseOffset: number, out: InitLeafSlot[]): void {
      if (t.kind === "array") {
        for (let i = 0; i < t.length; i++) {
          collectInitLeafSlots(t.elem, baseOffset + i * t.elem.size, out);
        }
        return;
      }
      if (t.kind === "struct") {
        const count = t.isUnion ? Math.min(1, t.fieldList.length) : t.fieldList.length;
        for (let i = 0; i < count; i++) {
          const fl = t.fieldList[i]!;
          if (fl.bitWidth !== undefined) {
            out.push({
              offset: baseOffset + fl.offset,
              type: fl.type,
              bitOffset: fl.bitOffset,
              bitWidth: fl.bitWidth,
              isSignedBitfield: fl.isSignedBitfield,
              is64Bitfield: fl.is64Bitfield,
            });
          } else {
            collectInitLeafSlots(fl.type, baseOffset + fl.offset, out);
          }
        }
        return;
      }
      out.push({ offset: baseOffset, type: t });
    }

    function emitAggregateInit(
      emitBaseAddr: () => void,
      aggType: CTypeInfo,
      initItems: CInitItem[] | undefined,
      initElements: CExpr[] | undefined,
      initExpr: CExpr | undefined,
      scope: CompileScope,
    ): void {
      if (initExpr !== undefined) {
        if (aggType.kind === "array" && initExpr.kind === "string") {
          const strBytes = unescapeCString(initExpr.value);
          const copyLen = Math.min(aggType.size, strBytes.length);
          emitBaseAddr();
          emit(VM_OP.RODATA_ADDR, internRodata(initExpr.value));
          emit(VM_OP.PUSH_I32, copyLen);
          emit(VM_OP.BUILTIN_MEMCPY);
          emit(VM_OP.DROP);
        } else if (isComplexType(aggType) && !isComplexType(inferExprType(initExpr, scope))) {
          emitBaseAddr();
          const rt = compileExpr(initExpr, scope);
          emitConvert(rt, PRIM_TYPES.f64);
          emit(VM_OP.STORE_F64);
          emitBaseAddr();
          emit(VM_OP.PUSH_I32, 8);
          emit(VM_OP.I32_ADD);
          emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
          emit(VM_OP.STORE_F64);
        } else if (aggType.kind === "struct") {
          emitBaseAddr();
          const rhsT = compileLValueAddr(initExpr, scope);
          if (rhsT) {
            emit(VM_OP.MEMCPY_IMM, aggType.size);
          } else {
            emit(VM_OP.DROP);
          }
        } else {
          emitBaseAddr();
          const t = compileExpr(initExpr, scope);
          emitConvert(t, aggType);
          emitStoreType(aggType);
        }
        return;
      }

      const items: CInitItem[] =
        initItems && initItems.length > 0
          ? initItems
          : initElements && initElements.length > 0
            ? initElements.map((expr) => ({ expr }))
            : [];
      if (items.length === 0) return;

      const emitAddrAt = (relOffset: number): void => {
        emitBaseAddr();
        if (relOffset > 0) {
          emit(VM_OP.PUSH_I32, relOffset);
          emit(VM_OP.I32_ADD);
        }
      };

      const emitLeafWrite = (slot: InitLeafSlot, expr: CExpr): void => {
        if (slot.bitWidth !== undefined) {
          compileBitfieldAssign(
            () => {
              emitAddrAt(slot.offset);
              return slot.type;
            },
            {
              name: "",
              type: slot.type,
              offset: slot.offset,
              bitOffset: slot.bitOffset,
              bitWidth: slot.bitWidth,
              isSignedBitfield: slot.isSignedBitfield,
              is64Bitfield: slot.is64Bitfield,
            },
            "=",
            expr,
            scope,
            false,
          );
          return;
        }
        emitAddrAt(slot.offset);
        const et = compileExpr(expr, scope);
        emitConvert(et, slot.type);
        emitStoreType(slot.type);
      };

      if (aggType.kind === "struct") {
        let cursorFieldIdx = 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i]!;
          let fl: CStructFieldLayout | undefined;
          if (item.field) {
            fl = aggType.fields.get(item.field);
            if (fl) {
              const foundIdx = aggType.fieldList.indexOf(fl);
              cursorFieldIdx = foundIdx >= 0 ? foundIdx + 1 : cursorFieldIdx;
            }
          } else {
            fl = aggType.fieldList[cursorFieldIdx++];
          }
          if (!fl) continue;

          if (fl.bitWidth !== undefined) {
            if (item.expr) {
              compileBitfieldAssign(
                () => {
                  emitAddrAt(fl.offset);
                  return fl.type;
                },
                fl,
                "=",
                item.expr,
                scope,
                false,
              );
            }
            continue;
          }

          if (item.nested !== undefined) {
            emitAggregateInit(() => emitAddrAt(fl.offset), fl.type, item.nested, undefined, undefined, scope);
          } else if (item.expr) {
            const inf = inferExprType(item.expr, scope);
            const isDirectAggValue =
              (fl.type.kind === "struct" && inf.kind === "struct") ||
              (fl.type.kind === "array" && item.expr.kind === "string");
            if ((fl.type.kind === "struct" || fl.type.kind === "array") && !isDirectAggValue) {
              const leaves: InitLeafSlot[] = [];
              collectInitLeafSlots(fl.type, fl.offset, leaves);
              for (let li = 0; li < leaves.length && i < items.length; li++) {
                const sub = items[i]!;
                if (sub.field || sub.index || sub.nested || !sub.expr) break;
                emitLeafWrite(leaves[li]!, sub.expr);
                if (li + 1 < leaves.length) i++;
              }
            } else {
              emitAggregateInit(() => emitAddrAt(fl.offset), fl.type, undefined, undefined, item.expr, scope);
            }
          }
        }
        return;
      }

      if (aggType.kind === "array") {
        let cursorIdx = 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i]!;
          if (item.index !== undefined) {
            const idx = Math.max(0, Math.trunc(item.index));
            cursorIdx = idx + 1;
            if (idx < aggType.length) {
              emitAggregateInit(
                () => emitAddrAt(idx * aggType.elem.size),
                aggType.elem,
                item.nested,
                undefined,
                item.expr,
                scope,
              );
            }
            continue;
          }

          const idx = cursorIdx++;
          if (idx >= aggType.length) break;

          if (item.nested !== undefined) {
            emitAggregateInit(
              () => emitAddrAt(idx * aggType.elem.size),
              aggType.elem,
              item.nested,
              undefined,
              undefined,
              scope,
            );
          } else if (item.expr) {
            const inf = inferExprType(item.expr, scope);
            const isDirectElemValue =
              (aggType.elem.kind === "struct" && inf.kind === "struct") ||
              (aggType.elem.kind === "array" && item.expr.kind === "string");
            if ((aggType.elem.kind === "array" || aggType.elem.kind === "struct") && !isDirectElemValue) {
              const leaves: InitLeafSlot[] = [];
              collectInitLeafSlots(aggType.elem, idx * aggType.elem.size, leaves);
              for (let li = 0; li < leaves.length && i < items.length; li++) {
                const sub = items[i]!;
                if (sub.field || sub.index || sub.nested || !sub.expr) break;
                emitLeafWrite(leaves[li]!, sub.expr);
                if (li + 1 < leaves.length) i++;
              }
            } else {
              emitAggregateInit(
                () => emitAddrAt(idx * aggType.elem.size),
                aggType.elem,
                undefined,
                undefined,
                item.expr,
                scope,
              );
            }
          }
        }
        return;
      }

      // Scalar / pointer element initialized via single-element brace list
      const firstItem = items[0];
      if (firstItem?.expr) {
        emitAggregateInit(emitBaseAddr, aggType, undefined, undefined, firstItem.expr, scope);
      }
    }

    function compileCompoundLiteralAddr(
      expr: Extract<CExpr, { kind: "compoundLiteral" }>,
      scope: CompileScope,
    ): CTypeInfo {
      let litType = resolveCType(registry, expr.targetType);
      if (litType.kind === "array" && litType.length === 0) {
        const count = expr.initItems?.length ?? 1;
        litType = makeArrayType(litType.elem, Math.max(1, count));
      }
      const tmpOff = allocLocalSlot(Math.max(1, litType.size), Math.max(1, litType.align));
      if (litType.kind === "array" || litType.kind === "struct") {
        emit(VM_OP.LOCAL_ADDR, tmpOff);
        emit(VM_OP.PUSH_I32, 0);
        emit(VM_OP.PUSH_I32, litType.size);
        emit(VM_OP.BUILTIN_MEMSET);
        emit(VM_OP.DROP);
      }
      emitAggregateInit(() => emit(VM_OP.LOCAL_ADDR, tmpOff), litType, expr.initItems, undefined, undefined, scope);
      emit(VM_OP.LOCAL_ADDR, tmpOff);
      return litType;
    }

    function compileUpdateExpr(
      expr: Extract<CExpr, { kind: "update" }>,
      scope: CompileScope,
      keepValue: boolean,
    ): CTypeInfo {
      const tType = compileLValueAddr(expr.target, scope);
      if (!tType) {
        if (keepValue) emit(VM_OP.PUSH_I32, 0);
        return PRIM_TYPES.i32;
      }

      const stepSign = expr.op === "++" ? 1 : -1;
      const emitStepOp = () => {
        if (tType.kind === "ptr") {
          const stride = Math.max(1, tType.pointee.size);
          emit(VM_OP.PUSH_I32, stride * stepSign);
          emit(VM_OP.I32_ADD);
          return;
        }
        const ep = effectivePrim(tType);
        if (ep === "f64") {
          emit(VM_OP.PUSH_F64_POOL, internF64(stepSign));
          emit(VM_OP.F64_ADD);
        } else if (ep === "i64" || ep === "u64") {
          emit(VM_OP.PUSH_I64_POOL, internI64(BigInt(stepSign)));
          emit(VM_OP.I64_ADD);
        } else {
          emit(VM_OP.PUSH_I32, stepSign);
          emit(VM_OP.I32_ADD);
        }
      };

      if (!keepValue) {
        emit(VM_OP.DUP);
        emitLoadType(tType);
        emitStepOp();
        emitStoreType(tType);
        return tType;
      }

      if (expr.prefix) {
        emit(VM_OP.DUP);
        emitLoadType(tType);
        emitStepOp();
        // Save new in scratch
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emit(VM_OP.SWAP);
        emitStoreType(tType);
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emitLoadType(tType);
        emitStoreType(tType);
        emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
        emitLoadType(tType);
        return tType;
      }

      // Postfix: save old in scratch, store old+step, push old
      emit(VM_OP.DUP);
      emitLoadType(tType);
      emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
      emit(VM_OP.SWAP);
      emitStoreType(tType);
      emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
      emitLoadType(tType);
      emitStepOp();
      emitStoreType(tType);
      emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
      emitLoadType(tType);
      return tType;
    }

    function compileBuiltinOrHostCall(callee: string, args: CExpr[], scope: CompileScope): CTypeInfo {
      if (callee === "alloca") {
        if (args[0]) {
          const st = compileExpr(args[0], scope);
          emitConvert(st, PRIM_TYPES.u32);
        } else {
          emit(VM_OP.PUSH_I32, 0);
        }
        emit(VM_OP.ALLOCA);
        return makePtrType(PRIM_TYPES.void);
      }

      if (IN_WASM_BUILTINS.has(callee)) {
        const argTypes = args.map((a) => compileExpr(a, scope));
        switch (callee) {
          case "malloc":
            if (argTypes[0]) emitConvert(argTypes[0], PRIM_TYPES.u32);
            emit(VM_OP.BUILTIN_MALLOC);
            return makePtrType(PRIM_TYPES.void);
          case "calloc":
            if (argTypes.length >= 2) {
              emitConvert(argTypes[1]!, PRIM_TYPES.u32);
              emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
              emit(VM_OP.SWAP);
              emit(VM_OP.STORE_I32);
              emitConvert(argTypes[0]!, PRIM_TYPES.u32);
              emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
              emit(VM_OP.LOAD_U32);
            }
            emit(VM_OP.BUILTIN_CALLOC);
            return makePtrType(PRIM_TYPES.void);
          case "realloc":
            if (argTypes[1]) emitConvert(argTypes[1], PRIM_TYPES.u32);
            emit(VM_OP.BUILTIN_REALLOC);
            return makePtrType(PRIM_TYPES.void);
          case "free":
            emit(VM_OP.BUILTIN_FREE);
            return PRIM_TYPES.void;
          case "memcpy":
            if (argTypes[2]) emitConvert(argTypes[2], PRIM_TYPES.u32);
            emit(VM_OP.BUILTIN_MEMCPY);
            return makePtrType(PRIM_TYPES.void);
          case "memmove":
            if (argTypes[2]) emitConvert(argTypes[2], PRIM_TYPES.u32);
            emit(VM_OP.BUILTIN_MEMMOVE);
            return makePtrType(PRIM_TYPES.void);
          case "memset":
            if (argTypes[2]) emitConvert(argTypes[2], PRIM_TYPES.u32);
            emit(VM_OP.BUILTIN_MEMSET);
            return makePtrType(PRIM_TYPES.void);
          case "memcmp":
            if (argTypes[2]) emitConvert(argTypes[2], PRIM_TYPES.u32);
            emit(VM_OP.BUILTIN_MEMCMP);
            return PRIM_TYPES.i32;
          case "strlen":
            emit(VM_OP.BUILTIN_STRLEN);
            return PRIM_TYPES.u32;
          case "strcmp":
            emit(VM_OP.BUILTIN_STRCMP);
            return PRIM_TYPES.i32;
          case "strncmp":
            if (argTypes[2]) emitConvert(argTypes[2], PRIM_TYPES.u32);
            emit(VM_OP.BUILTIN_STRNCMP);
            return PRIM_TYPES.i32;
          case "strcpy":
            emit(VM_OP.BUILTIN_STRCPY);
            return makePtrType(PRIM_TYPES.i8);
          case "strncpy":
            if (argTypes[2]) emitConvert(argTypes[2], PRIM_TYPES.u32);
            emit(VM_OP.BUILTIN_STRNCPY);
            return makePtrType(PRIM_TYPES.i8);
          case "strcat":
            emit(VM_OP.BUILTIN_STRCAT);
            return makePtrType(PRIM_TYPES.i8);
        }
      }

      // Evaluate all arguments onto operand stack first so nested host calls cannot clobber HOST_ARGS_BASE
      const argCount = Math.min(args.length, 32);
      const argTypes: CTypeInfo[] = [];
      for (let i = 0; i < argCount; i++) {
        argTypes.push(compileExpr(args[i]!, scope));
      }
      for (let i = argCount - 1; i >= 0; i--) {
        const tag = argTagForType(argTypes[i]!);
        emit(VM_OP.HOST_CALL_ARG, (tag << 8) | (i & 0xff));
      }
      const callId = getHostCallId(callee);
      emit(VM_OP.HOST_STDLIB_CALL, (argCount << 16) | (callId & 0xffff));
      return getStdlibReturnType(callee, argTypes, registry);
    }

    function compileExpr(expr: CExpr, scope: CompileScope): CTypeInfo {
      switch (expr.kind) {
        case "number": {
          const lit = resolveNumberLiteral(expr);
          if (lit.type.kind === "prim" && isFloatPrim(lit.type.prim)) {
            emit(VM_OP.PUSH_F64_POOL, internF64(lit.value));
          } else if (lit.bigVal !== undefined) {
            emit(VM_OP.PUSH_I64_POOL, internI64(lit.bigVal));
          } else {
            emit(VM_OP.PUSH_I32, lit.value);
          }
          return lit.type;
        }
        case "string": {
          const roOffset = internRodata(expr.value);
          emit(VM_OP.RODATA_ADDR, roOffset);
          return makePtrType(PRIM_TYPES.i8);
        }
        case "boolean": {
          emit(VM_OP.PUSH_I32, expr.value ? 1 : 0);
          return expr.isNull ? makePtrType(PRIM_TYPES.void) : PRIM_TYPES.bool;
        }
        case "special": {
          const kind = expr.name === "TIME" ? 0 : expr.name === "DT" ? 1 : 2;
          emit(VM_OP.READ_SPECIAL, kind);
          if (expr.name === "FIRST_STEP") {
            emit(VM_OP.F64_TO_I32_S);
            return PRIM_TYPES.bool;
          }
          return PRIM_TYPES.f64;
        }
        case "port": {
          emit(VM_OP.READ_PORT, getPortId(expr.portName));
          return PRIM_TYPES.f64;
        }
        case "sizeof": {
          if (expr.targetType) {
            emit(VM_OP.PUSH_I32, resolveCType(registry, expr.targetType).size);
          } else if (expr.targetExpr) {
            if (expr.targetExpr.kind === "var") {
              const sym = lookupVar(scope, expr.targetExpr.name);
              if (sym?.vlaByteSizeOffset !== undefined) {
                emit(VM_OP.LOCAL_ADDR, sym.vlaByteSizeOffset);
                emit(VM_OP.LOAD_U32);
                return PRIM_TYPES.u32;
              }
            }
            const inf = inferExprType(expr.targetExpr, scope);
            emit(VM_OP.PUSH_I32, inf.size);
          } else {
            emit(VM_OP.PUSH_I32, expr.fallbackSize ?? 4);
          }
          return PRIM_TYPES.u32;
        }
        case "var": {
          if (expr.name === "__func__") {
            emit(VM_OP.RODATA_ADDR, internRodata(fnInfo.name));
            return makePtrType(PRIM_TYPES.i8);
          }
          if (expr.name === "errno") {
            emit(VM_OP.HOST_STDLIB_CALL, 0); // callId 0 = __get_errno
            return PRIM_TYPES.i32;
          }
          const sym = lookupVar(scope, expr.name);
          if (sym) {
            emitSymbolAddr(sym);
            if (sym.type.kind === "array") {
              // Array decays to pointer to first element
              return makePtrType(sym.type.elem);
            }
            if (sym.type.kind === "struct") {
              return sym.type;
            }
            emitLoadType(sym.type);
            return sym.type;
          }
          const fn = funcByName.get(expr.name);
          if (fn) {
            emit(VM_OP.PUSH_I32, VM_MEM.FUNC_TABLE_BASE + fn.index * VM_MEM.FUNC_TABLE_STRIDE);
            return makePtrType(fn.returnType, true);
          }
          if (registry.enums.has(expr.name)) {
            emit(VM_OP.PUSH_I32, registry.enums.get(expr.name)!);
            return PRIM_TYPES.i32;
          }
          const bc = BUILTIN_CONSTANTS[expr.name];
          if (bc) {
            if (isFloatPrim(bc.prim)) {
              emit(VM_OP.PUSH_F64_POOL, internF64(bc.value));
            } else if (isInt64Prim(bc.prim)) {
              emit(VM_OP.PUSH_I64_POOL, internI64(BigInt(Math.trunc(bc.value))));
            } else {
              emit(VM_OP.PUSH_I32, bc.value);
            }
            return PRIM_TYPES[bc.prim];
          }
          emit(VM_OP.PUSH_I32, 0);
          return PRIM_TYPES.i32;
        }
        case "addressof": {
          if (expr.varName && !expr.target) {
            const sym = lookupVar(scope, expr.varName);
            if (sym) {
              emitSymbolAddr(sym);
              return makePtrType(sym.type);
            }
            const fn = funcByName.get(expr.varName);
            if (fn) {
              emit(VM_OP.PUSH_I32, VM_MEM.FUNC_TABLE_BASE + fn.index * VM_MEM.FUNC_TABLE_STRIDE);
              return makePtrType(fn.returnType, true);
            }
          }
          if (expr.target) {
            if (expr.target.kind === "var") {
              const fn = funcByName.get(expr.target.name);
              if (fn) {
                emit(VM_OP.PUSH_I32, VM_MEM.FUNC_TABLE_BASE + fn.index * VM_MEM.FUNC_TABLE_STRIDE);
                return makePtrType(fn.returnType, true);
              }
            }
            const tType = compileLValueAddr(expr.target, scope);
            if (tType) return makePtrType(tType);
          }
          emit(VM_OP.PUSH_I32, 0);
          return makePtrType(PRIM_TYPES.void);
        }
        case "deref": {
          const ptrType = compileExpr(expr.expr, scope);
          const pointee =
            ptrType.kind === "ptr" ? ptrType.pointee : ptrType.kind === "array" ? ptrType.elem : PRIM_TYPES.i32;
          if (pointee.kind === "array") {
            return makePtrType(pointee.elem);
          }
          if (pointee.kind === "struct") {
            return pointee;
          }
          emitLoadType(pointee);
          return pointee;
        }
        case "subscript": {
          if (!expr.baseExpr) {
            const sym = lookupVar(scope, expr.arrayName);
            if (!sym && allowImplicitStateArrays) {
              const lower = expr.arrayName.toLowerCase();
              if (lower === "statesreal" || lower === "storf" || lower === "s" || lower === "x") {
                const it = compileExpr(expr.indexExpr, scope);
                emitConvert(it, PRIM_TYPES.i32);
                emit(VM_OP.READ_STATE_REAL);
                return PRIM_TYPES.f64;
              }
              if (lower === "statesint" || lower === "stori") {
                const it = compileExpr(expr.indexExpr, scope);
                emitConvert(it, PRIM_TYPES.i32);
                emit(VM_OP.READ_STATE_INT);
                return PRIM_TYPES.i32;
              }
            }
          }
          const elemType = compileLValueAddr(expr, scope);
          if (!elemType) {
            emit(VM_OP.PUSH_I32, 0);
            return PRIM_TYPES.i32;
          }
          if (elemType.kind === "array") return makePtrType(elemType.elem);
          if (elemType.kind === "struct") return elemType;
          emitLoadType(elemType);
          return elemType;
        }
        case "member": {
          const bf = resolveMemberField(expr, scope);
          const fType = compileLValueAddr(expr, scope);
          if (!fType) return PRIM_TYPES.i32;
          if (bf && bf.bitWidth !== undefined) {
            if (bf.is64Bitfield || bf.bitWidth > 32) {
              emit(VM_OP.LOAD_I64);
              emitBitfieldExtractFrom64(bf.bitOffset ?? 0, bf.bitWidth, bf.isSignedBitfield ?? false);
              return bf.isSignedBitfield ? PRIM_TYPES.i64 : PRIM_TYPES.u64;
            }
            emit(VM_OP.LOAD_U32);
            emitBitfieldExtractFromWord(bf.bitOffset ?? 0, bf.bitWidth, bf.isSignedBitfield ?? false);
            return bf.isSignedBitfield ? PRIM_TYPES.i32 : PRIM_TYPES.u32;
          }
          if (fType.kind === "array") return makePtrType(fType.elem);
          if (fType.kind === "struct") return fType;
          emitLoadType(fType);
          return fType;
        }
        case "compoundLiteral": {
          const litType = compileCompoundLiteralAddr(expr, scope);
          if (litType.kind === "array") return makePtrType(litType.elem);
          if (litType.kind === "struct") return litType;
          emitLoadType(litType);
          return litType;
        }
        case "assignExpr": {
          const bf = expr.target.kind === "member" ? resolveMemberField(expr.target, scope) : undefined;
          return compileAssignToAddress(
            () => compileLValueAddr(expr.target, scope),
            expr.op as CAssignOp,
            expr.value,
            scope,
            true,
            bf,
          );
        }
        case "cast": {
          const targetType = resolveCType(registry, expr.targetType);
          const fromType = compileExpr(expr.expr, scope);
          if (isComplexType(targetType) && !isComplexType(fromType)) {
            emitConvert(fromType, PRIM_TYPES.f64);
            const resSlot = allocLocalSlot(16, 8);
            emit(VM_OP.LOCAL_ADDR, resSlot);
            emit(VM_OP.SWAP);
            emit(VM_OP.STORE_F64);
            emit(VM_OP.LOCAL_ADDR, resSlot);
            emit(VM_OP.PUSH_I32, 8);
            emit(VM_OP.I32_ADD);
            emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
            emit(VM_OP.STORE_F64);
            emit(VM_OP.LOCAL_ADDR, resSlot);
            return targetType;
          }
          if (!isComplexType(targetType) && isComplexType(fromType)) {
            emit(VM_OP.LOAD_F64);
            emitConvert(PRIM_TYPES.f64, targetType);
            return targetType;
          }
          if (isComplexType(targetType) && isComplexType(fromType)) {
            return targetType;
          }
          emitConvert(fromType, targetType);
          return targetType;
        }
        case "update":
          return compileUpdateExpr(expr, scope, true);
        case "unary": {
          const t = compileExpr(expr.expr, scope);
          if (expr.op === "+") return t;
          if (expr.op === "!") {
            emitPushTruthiness(t);
            emit(VM_OP.BOOL_NOT);
            return PRIM_TYPES.i32;
          }
          if (expr.op === "-") {
            if (isComplexType(t)) {
              const ptrSlot = allocLocalSlot(4, 4);
              const resSlot = allocLocalSlot(16, 8);
              emit(VM_OP.LOCAL_ADDR, ptrSlot);
              emit(VM_OP.SWAP);
              emit(VM_OP.STORE_I32);
              emit(VM_OP.LOCAL_ADDR, resSlot);
              emit(VM_OP.LOCAL_ADDR, ptrSlot);
              emit(VM_OP.LOAD_U32);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.F64_NEG);
              emit(VM_OP.STORE_F64);
              emit(VM_OP.LOCAL_ADDR, resSlot);
              emit(VM_OP.PUSH_I32, 8);
              emit(VM_OP.I32_ADD);
              emit(VM_OP.LOCAL_ADDR, ptrSlot);
              emit(VM_OP.LOAD_U32);
              emit(VM_OP.PUSH_I32, 8);
              emit(VM_OP.I32_ADD);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.F64_NEG);
              emit(VM_OP.STORE_F64);
              emit(VM_OP.LOCAL_ADDR, resSlot);
              return t;
            }
            const ep = effectivePrim(t);
            if (ep === "f64") emit(VM_OP.F64_NEG);
            else if (ep === "i64" || ep === "u64") emit(VM_OP.I64_NEG);
            else emit(VM_OP.I32_NEG);
            return t;
          }
          if (expr.op === "~") {
            const ep = effectivePrim(t);
            if (ep === "i64" || ep === "u64") emit(VM_OP.I64_NOT);
            else emit(VM_OP.I32_NOT);
            return t;
          }
          return t;
        }
        case "ternary": {
          const elseLbl = newLabel();
          const endLbl = newLabel();
          const condT = compileExpr(expr.cond, scope);
          emitPushTruthiness(condT);
          emitJump(VM_OP.JMP_IF_ZERO, elseLbl);

          const resT = inferExprType(expr, scope);
          const emitBranch = (branchExpr: CExpr): void => {
            const bt = compileExpr(branchExpr, scope);
            if (isComplexType(resT) && !isComplexType(bt)) {
              emitConvert(bt, PRIM_TYPES.f64);
              const resSlot = allocLocalSlot(16, 8);
              emit(VM_OP.LOCAL_ADDR, resSlot);
              emit(VM_OP.SWAP);
              emit(VM_OP.STORE_F64);
              emit(VM_OP.LOCAL_ADDR, resSlot);
              emit(VM_OP.PUSH_I32, 8);
              emit(VM_OP.I32_ADD);
              emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
              emit(VM_OP.STORE_F64);
              emit(VM_OP.LOCAL_ADDR, resSlot);
            } else if (!isComplexType(resT)) {
              emitConvert(bt, resT);
            }
          };
          emitBranch(expr.thenExpr);
          emitJump(VM_OP.JMP, endLbl);

          bindLabel(elseLbl);
          emitBranch(expr.elseExpr);
          bindLabel(endLbl);
          return resT;
        }
        case "binary": {
          if (expr.op === "&&") {
            const falseLbl = newLabel();
            const endLbl = newLabel();
            const lt = compileExpr(expr.left, scope);
            emitPushTruthiness(lt);
            emitJump(VM_OP.JMP_IF_ZERO, falseLbl);
            const rt = compileExpr(expr.right, scope);
            emitPushTruthiness(rt);
            emitJump(VM_OP.JMP, endLbl);
            bindLabel(falseLbl);
            emit(VM_OP.PUSH_I32, 0);
            bindLabel(endLbl);
            return PRIM_TYPES.i32;
          }
          if (expr.op === "||") {
            const trueLbl = newLabel();
            const endLbl = newLabel();
            const lt = compileExpr(expr.left, scope);
            emitPushTruthiness(lt);
            emitJump(VM_OP.JMP_IF_NOT_ZERO, trueLbl);
            const rt = compileExpr(expr.right, scope);
            emitPushTruthiness(rt);
            emitJump(VM_OP.JMP, endLbl);
            bindLabel(trueLbl);
            emit(VM_OP.PUSH_I32, 1);
            bindLabel(endLbl);
            return PRIM_TYPES.i32;
          }

          const lComplexHint = inferExprType(expr.left, scope);
          const rComplexHint = inferExprType(expr.right, scope);
          if (isComplexType(lComplexHint) || isComplexType(rComplexHint)) {
            const complexT = registry.structs.get("__complex_f64")!;
            const arSlot = allocLocalSlot(8, 8);
            const aiSlot = allocLocalSlot(8, 8);
            const brSlot = allocLocalSlot(8, 8);
            const biSlot = allocLocalSlot(8, 8);
            emitLoadComplexFromExpr(expr.left, scope, arSlot, aiSlot);
            emitLoadComplexFromExpr(expr.right, scope, brSlot, biSlot);
            if (expr.op === "==" || expr.op === "!=") {
              emit(VM_OP.LOCAL_ADDR, arSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.LOCAL_ADDR, brSlot);
              emit(VM_OP.LOAD_F64);
              emit(expr.op === "==" ? VM_OP.F64_EQ : VM_OP.F64_NE);
              emit(VM_OP.LOCAL_ADDR, aiSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.LOCAL_ADDR, biSlot);
              emit(VM_OP.LOAD_F64);
              emit(expr.op === "==" ? VM_OP.F64_EQ : VM_OP.F64_NE);
              emit(expr.op === "==" ? VM_OP.I32_AND : VM_OP.I32_OR);
              return PRIM_TYPES.i32;
            }
            if (expr.op === "+" || expr.op === "-" || expr.op === "*" || expr.op === "/") {
              const resSlot = allocLocalSlot(16, 8);
              emitComplexArithIntoAddr(() => emit(VM_OP.LOCAL_ADDR, resSlot), expr.op, arSlot, aiSlot, brSlot, biSlot);
              emit(VM_OP.LOCAL_ADDR, resSlot);
              return complexT;
            }
          }

          const lt = compileExpr(expr.left, scope);
          // Pointer arithmetic
          if (isPointerType(lt)) {
            const rt = compileExpr(expr.right, scope);
            if (isPointerType(rt) && expr.op === "-") {
              emit(VM_OP.I32_SUB);
              const stride = Math.max(1, lt.pointee.size);
              if (stride !== 1) {
                emit(VM_OP.PUSH_I32, stride);
                emit(VM_OP.I32_DIV_S);
              }
              return PRIM_TYPES.i32;
            }
            if (!isPointerType(rt) && (expr.op === "+" || expr.op === "-")) {
              emitConvert(rt, PRIM_TYPES.i32);
              const stride = Math.max(1, lt.pointee.size);
              if (stride !== 1) {
                emit(VM_OP.PUSH_I32, stride);
                emit(VM_OP.I32_MUL);
              }
              emit(expr.op === "+" ? VM_OP.I32_ADD : VM_OP.I32_SUB);
              return lt;
            }
            if (["==", "!=", "<", "<=", ">", ">="].includes(expr.op)) {
              emitConvert(rt, PRIM_TYPES.u32);
              emit(
                expr.op === "=="
                  ? VM_OP.I32_EQ
                  : expr.op === "!="
                    ? VM_OP.I32_NE
                    : expr.op === "<"
                      ? VM_OP.I32_LT_U
                      : expr.op === "<="
                        ? VM_OP.I32_LE_U
                        : expr.op === ">"
                          ? VM_OP.I32_GT_U
                          : VM_OP.I32_GE_U,
              );
              return PRIM_TYPES.i32;
            }
          }

          const rTypeHint = inferExprType(expr.right, scope);
          if (isPointerType(rTypeHint) && !isPointerType(lt) && expr.op === "+") {
            emitConvert(lt, PRIM_TYPES.i32);
            const stride = Math.max(1, rTypeHint.pointee.size);
            if (stride !== 1) {
              emit(VM_OP.PUSH_I32, stride);
              emit(VM_OP.I32_MUL);
            }
            compileExpr(expr.right, scope);
            emit(VM_OP.I32_ADD);
            return rTypeHint;
          }

          const workType = commonArithType(lt, rTypeHint);
          emitConvert(lt, workType);
          const rt = compileExpr(expr.right, scope);
          emitConvert(rt, workType);

          const wp = effectivePrim(workType);
          const isCmp = ["==", "!=", "<", "<=", ">", ">="].includes(expr.op);
          if (wp === "f64") {
            switch (expr.op) {
              case "+":
                emit(VM_OP.F64_ADD);
                break;
              case "-":
                emit(VM_OP.F64_SUB);
                break;
              case "*":
                emit(VM_OP.F64_MUL);
                break;
              case "/":
                emit(VM_OP.F64_DIV);
                break;
              case "==":
                emit(VM_OP.F64_EQ);
                break;
              case "!=":
                emit(VM_OP.F64_NE);
                break;
              case "<":
                emit(VM_OP.F64_LT);
                break;
              case "<=":
                emit(VM_OP.F64_LE);
                break;
              case ">":
                emit(VM_OP.F64_GT);
                break;
              case ">=":
                emit(VM_OP.F64_GE);
                break;
            }
            return isCmp ? PRIM_TYPES.i32 : workType;
          }
          if (wp === "i64" || wp === "u64") {
            const u = wp === "u64";
            switch (expr.op) {
              case "+":
                emit(VM_OP.I64_ADD);
                break;
              case "-":
                emit(VM_OP.I64_SUB);
                break;
              case "*":
                emit(VM_OP.I64_MUL);
                break;
              case "/":
                emit(u ? VM_OP.I64_DIV_U : VM_OP.I64_DIV_S);
                break;
              case "%":
                emit(u ? VM_OP.I64_REM_U : VM_OP.I64_REM_S);
                break;
              case "&":
                emit(VM_OP.I64_AND);
                break;
              case "|":
                emit(VM_OP.I64_OR);
                break;
              case "^":
                emit(VM_OP.I64_XOR);
                break;
              case "<<":
                emit(VM_OP.I64_SHL);
                break;
              case ">>":
                emit(u ? VM_OP.I64_SHR_U : VM_OP.I64_SHR_S);
                break;
              case "==":
                emit(VM_OP.I64_EQ);
                break;
              case "!=":
                emit(VM_OP.I64_NE);
                break;
              case "<":
                emit(u ? VM_OP.I64_LT_U : VM_OP.I64_LT_S);
                break;
              case "<=":
                emit(u ? VM_OP.I64_LE_U : VM_OP.I64_LE_S);
                break;
              case ">":
                emit(u ? VM_OP.I64_GT_U : VM_OP.I64_GT_S);
                break;
              case ">=":
                emit(u ? VM_OP.I64_GE_U : VM_OP.I64_GE_S);
                break;
            }
            return isCmp ? PRIM_TYPES.i32 : workType;
          }
          const u = wp === "u32";
          switch (expr.op) {
            case "+":
              emit(VM_OP.I32_ADD);
              break;
            case "-":
              emit(VM_OP.I32_SUB);
              break;
            case "*":
              emit(VM_OP.I32_MUL);
              break;
            case "/":
              emit(u ? VM_OP.I32_DIV_U : VM_OP.I32_DIV_S);
              break;
            case "%":
              emit(u ? VM_OP.I32_REM_U : VM_OP.I32_REM_S);
              break;
            case "&":
              emit(VM_OP.I32_AND);
              break;
            case "|":
              emit(VM_OP.I32_OR);
              break;
            case "^":
              emit(VM_OP.I32_XOR);
              break;
            case "<<":
              emit(VM_OP.I32_SHL);
              break;
            case ">>":
              emit(u ? VM_OP.I32_SHR_U : VM_OP.I32_SHR_S);
              break;
            case "==":
              emit(VM_OP.I32_EQ);
              break;
            case "!=":
              emit(VM_OP.I32_NE);
              break;
            case "<":
              emit(u ? VM_OP.I32_LT_U : VM_OP.I32_LT_S);
              break;
            case "<=":
              emit(u ? VM_OP.I32_LE_U : VM_OP.I32_LE_S);
              break;
            case ">":
              emit(u ? VM_OP.I32_GT_U : VM_OP.I32_GT_S);
              break;
            case ">=":
              emit(u ? VM_OP.I32_GE_U : VM_OP.I32_GE_S);
              break;
          }
          return isCmp ? PRIM_TYPES.i32 : workType;
        }
        case "math":
          return compileBuiltinOrHostCall(expr.func, expr.args, scope);
        case "call": {
          if (expr.callee === "__ms_complex_i") {
            const complexT = registry.structs.get("__complex_f64")!;
            const resSlot = allocLocalSlot(16, 8);
            emit(VM_OP.LOCAL_ADDR, resSlot);
            emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
            emit(VM_OP.STORE_F64);
            emit(VM_OP.LOCAL_ADDR, resSlot);
            emit(VM_OP.PUSH_I32, 8);
            emit(VM_OP.I32_ADD);
            emit(VM_OP.PUSH_F64_POOL, internF64(1.0));
            emit(VM_OP.STORE_F64);
            emit(VM_OP.LOCAL_ADDR, resSlot);
            return complexT;
          }
          if (
            expr.callee === "creal" ||
            expr.callee === "crealf" ||
            expr.callee === "cimag" ||
            expr.callee === "cimagf" ||
            expr.callee === "conj" ||
            expr.callee === "conjf" ||
            expr.callee === "cabs" ||
            expr.callee === "cabsf" ||
            expr.callee === "carg" ||
            expr.callee === "cargf"
          ) {
            const reSlot = allocLocalSlot(8, 8);
            const imSlot = allocLocalSlot(8, 8);
            if (expr.args[0]) {
              emitLoadComplexFromExpr(expr.args[0], scope, reSlot, imSlot);
            } else {
              emit(VM_OP.LOCAL_ADDR, reSlot);
              emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
              emit(VM_OP.STORE_F64);
              emit(VM_OP.LOCAL_ADDR, imSlot);
              emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
              emit(VM_OP.STORE_F64);
            }
            const isFloat = expr.callee.endsWith("f");
            if (expr.callee === "creal" || expr.callee === "crealf") {
              emit(VM_OP.LOCAL_ADDR, reSlot);
              emit(VM_OP.LOAD_F64);
              if (isFloat) {
                emit(VM_OP.F64_TO_F32);
                return PRIM_TYPES.f32;
              }
              return PRIM_TYPES.f64;
            }
            if (expr.callee === "cimag" || expr.callee === "cimagf") {
              emit(VM_OP.LOCAL_ADDR, imSlot);
              emit(VM_OP.LOAD_F64);
              if (isFloat) {
                emit(VM_OP.F64_TO_F32);
                return PRIM_TYPES.f32;
              }
              return PRIM_TYPES.f64;
            }
            if (expr.callee === "conj" || expr.callee === "conjf") {
              const complexT = registry.structs.get("__complex_f64")!;
              const resSlot = allocLocalSlot(16, 8);
              emit(VM_OP.LOCAL_ADDR, resSlot);
              emit(VM_OP.LOCAL_ADDR, reSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.STORE_F64);
              emit(VM_OP.LOCAL_ADDR, resSlot);
              emit(VM_OP.PUSH_I32, 8);
              emit(VM_OP.I32_ADD);
              emit(VM_OP.LOCAL_ADDR, imSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.F64_NEG);
              emit(VM_OP.STORE_F64);
              emit(VM_OP.LOCAL_ADDR, resSlot);
              return complexT;
            }
            const tag = argTagForType(PRIM_TYPES.f64);
            if (expr.callee === "cabs" || expr.callee === "cabsf") {
              emit(VM_OP.LOCAL_ADDR, reSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.LOCAL_ADDR, imSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.HOST_CALL_ARG, (tag << 8) | 1);
              emit(VM_OP.HOST_CALL_ARG, (tag << 8) | 0);
              emit(VM_OP.HOST_STDLIB_CALL, (2 << 16) | (getHostCallId("hypot") & 0xffff));
            } else {
              emit(VM_OP.LOCAL_ADDR, imSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.LOCAL_ADDR, reSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.HOST_CALL_ARG, (tag << 8) | 1);
              emit(VM_OP.HOST_CALL_ARG, (tag << 8) | 0);
              emit(VM_OP.HOST_STDLIB_CALL, (2 << 16) | (getHostCallId("atan2") & 0xffff));
            }
            if (isFloat) {
              emit(VM_OP.F64_TO_F32);
              return PRIM_TYPES.f32;
            }
            return PRIM_TYPES.f64;
          }
          if (
            expr.callee === "cexp" ||
            expr.callee === "cexpf" ||
            expr.callee === "clog" ||
            expr.callee === "clogf" ||
            expr.callee === "csin" ||
            expr.callee === "csinf" ||
            expr.callee === "ccos" ||
            expr.callee === "ccosf" ||
            expr.callee === "ctan" ||
            expr.callee === "ctanf" ||
            expr.callee === "csqrt" ||
            expr.callee === "csqrtf" ||
            expr.callee === "cpow" ||
            expr.callee === "cpowf"
          ) {
            const complexT = registry.structs.get("struct __complex_f64")!;
            const resSlot = allocLocalSlot(16, 8);
            const arSlot = allocLocalSlot(8, 8);
            const aiSlot = allocLocalSlot(8, 8);
            if (expr.args[0]) {
              emitLoadComplexFromExpr(expr.args[0], scope, arSlot, aiSlot);
            } else {
              emit(VM_OP.LOCAL_ADDR, arSlot);
              emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
              emit(VM_OP.STORE_F64);
              emit(VM_OP.LOCAL_ADDR, aiSlot);
              emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
              emit(VM_OP.STORE_F64);
            }
            const baseName = expr.callee.endsWith("f") ? expr.callee.slice(0, -1) : expr.callee;
            const f64Tag = argTagForType(PRIM_TYPES.f64);
            const ptrTag = VM_ARG_TAG.PTR;
            if (baseName === "cpow") {
              const brSlot = allocLocalSlot(8, 8);
              const biSlot = allocLocalSlot(8, 8);
              if (expr.args[1]) {
                emitLoadComplexFromExpr(expr.args[1], scope, brSlot, biSlot);
              } else {
                emit(VM_OP.LOCAL_ADDR, brSlot);
                emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
                emit(VM_OP.STORE_F64);
                emit(VM_OP.LOCAL_ADDR, biSlot);
                emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
                emit(VM_OP.STORE_F64);
              }
              emit(VM_OP.LOCAL_ADDR, resSlot);
              emit(VM_OP.LOCAL_ADDR, arSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.LOCAL_ADDR, aiSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.LOCAL_ADDR, brSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.LOCAL_ADDR, biSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.HOST_CALL_ARG, (f64Tag << 8) | 4);
              emit(VM_OP.HOST_CALL_ARG, (f64Tag << 8) | 3);
              emit(VM_OP.HOST_CALL_ARG, (f64Tag << 8) | 2);
              emit(VM_OP.HOST_CALL_ARG, (f64Tag << 8) | 1);
              emit(VM_OP.HOST_CALL_ARG, (ptrTag << 8) | 0);
              emit(VM_OP.HOST_STDLIB_CALL, (5 << 16) | (getHostCallId("__ms_cpow") & 0xffff));
            } else {
              emit(VM_OP.LOCAL_ADDR, resSlot);
              emit(VM_OP.LOCAL_ADDR, arSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.LOCAL_ADDR, aiSlot);
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.HOST_CALL_ARG, (f64Tag << 8) | 2);
              emit(VM_OP.HOST_CALL_ARG, (f64Tag << 8) | 1);
              emit(VM_OP.HOST_CALL_ARG, (ptrTag << 8) | 0);
              emit(VM_OP.HOST_STDLIB_CALL, (3 << 16) | (getHostCallId(`__ms_${baseName}`) & 0xffff));
            }
            emit(VM_OP.DROP);
            emit(VM_OP.LOCAL_ADDR, resSlot);
            return complexT;
          }
          if (expr.callee === "__ms_va_start") {
            if (expr.args[0]) {
              const apT = compileLValueAddr(expr.args[0], scope);
              if (apT) {
                emit(VM_OP.VA_START);
                emit(VM_OP.STORE_I32);
              }
            }
            emit(VM_OP.PUSH_I32, 0);
            return PRIM_TYPES.void;
          }
          if (expr.callee === "__ms_va_end") {
            if (expr.args[0]) {
              const apT = compileLValueAddr(expr.args[0], scope);
              if (apT) {
                emit(VM_OP.PUSH_I32, 0);
                emit(VM_OP.STORE_I32);
              }
            }
            emit(VM_OP.PUSH_I32, 0);
            return PRIM_TYPES.void;
          }
          if (expr.callee === "__ms_va_arg") {
            const targetType = expr.args[1]
              ? (() => {
                  const pt = inferExprType(expr.args[1], scope);
                  return pt.kind === "ptr" ? pt.pointee : pt;
                })()
              : PRIM_TYPES.i32;
            const apT = expr.args[0] ? compileLValueAddr(expr.args[0], scope) : null;
            if (!apT) {
              emit(VM_OP.PUSH_I32, 0);
              return targetType;
            }
            emit(VM_OP.DUP);
            emit(VM_OP.LOAD_U32);
            emit(VM_OP.LOCAL_ADDR, bfAddrScratchOffset);
            emit(VM_OP.SWAP);
            emit(VM_OP.STORE_I32);
            emit(VM_OP.LOCAL_ADDR, bfAddrScratchOffset);
            emit(VM_OP.LOAD_U32);
            emit(VM_OP.PUSH_I32, 8);
            emit(VM_OP.I32_ADD);
            emit(VM_OP.STORE_I32);
            emit(VM_OP.LOCAL_ADDR, bfAddrScratchOffset);
            emit(VM_OP.LOAD_U32);
            if (targetType.kind === "struct") {
              emit(VM_OP.LOAD_U32);
            } else if (targetType.kind === "prim" && targetType.prim === "f32") {
              emit(VM_OP.LOAD_F64);
              emit(VM_OP.F64_TO_F32);
            } else {
              emitLoadType(targetType);
            }
            return targetType;
          }
          if (expr.callee === "setjmp") {
            if (expr.args[0]) {
              compileExpr(expr.args[0], scope);
              emit(VM_OP.SETJMP);
            } else {
              emit(VM_OP.PUSH_I32, 0);
            }
            return PRIM_TYPES.i32;
          }
          if (expr.callee === "longjmp") {
            if (expr.args[0]) {
              compileExpr(expr.args[0], scope);
              if (expr.args[1]) {
                const vt = compileExpr(expr.args[1], scope);
                emitConvert(vt, PRIM_TYPES.i32);
              } else {
                emit(VM_OP.PUSH_I32, 1);
              }
              emit(VM_OP.LONGJMP);
            }
            emit(VM_OP.PUSH_I32, 0);
            return PRIM_TYPES.void;
          }

          const targetFn = funcByName.get(expr.callee);
          if (targetFn) {
            let sretSlot: number | undefined;
            if (targetFn.returnType.kind === "struct") {
              sretSlot = allocLocalSlot(Math.max(1, targetFn.returnType.size), Math.max(1, targetFn.returnType.align));
              emit(VM_OP.LOCAL_ADDR, sretSlot);
            }
            for (let i = 0; i < targetFn.params.length; i++) {
              const pType = targetFn.params[i]!.type;
              const aExpr = expr.args[i];
              if (aExpr) {
                const at = compileExpr(aExpr, scope);
                if (pType.kind !== "struct") {
                  emitConvert(at, pType);
                }
              } else {
                emit(VM_OP.PUSH_I32, 0);
              }
            }
            if (targetFn.isVariadic) {
              for (let i = targetFn.params.length; i < expr.args.length; i++) {
                compileExpr(expr.args[i]!, scope);
              }
              const totalArgs = Math.max(targetFn.params.length, expr.args.length) + (sretSlot !== undefined ? 1 : 0);
              emit(VM_OP.CALL_VARARG, ((totalArgs & 0xff) << 8) | (targetFn.index & 0xff));
            } else {
              emit(VM_OP.CALL, targetFn.index);
            }
            if (sretSlot !== undefined) {
              emit(VM_OP.DROP);
              emit(VM_OP.LOCAL_ADDR, sretSlot);
            }
            return targetFn.returnType;
          }
          // Check if callee is a function pointer variable in scope
          const varSym = lookupVar(scope, expr.callee);
          if (varSym && varSym.type.kind === "ptr") {
            const retT = varSym.type.isFnPtr ? varSym.type.pointee : PRIM_TYPES.f64;
            let sretSlot: number | undefined;
            if (retT.kind === "struct") {
              sretSlot = allocLocalSlot(Math.max(1, retT.size), Math.max(1, retT.align));
              emit(VM_OP.LOCAL_ADDR, sretSlot);
            }
            for (const a of expr.args) {
              compileExpr(a, scope);
            }
            emitSymbolAddr(varSym);
            emitLoadType(varSym.type);
            emit(VM_OP.CALL_INDIRECT, expr.args.length + (sretSlot !== undefined ? 1 : 0));
            if (sretSlot !== undefined) {
              emit(VM_OP.DROP);
              emit(VM_OP.LOCAL_ADDR, sretSlot);
            }
            return retT;
          }
          return compileBuiltinOrHostCall(expr.callee, expr.args, scope);
        }
        case "indirectCall": {
          let fnTarget = expr.calleeExpr;
          // Unwrap (*fp)(...) -> fp (calling a function pointer in C accepts either fp(...) or (*fp)(...))
          if (fnTarget.kind === "deref") {
            const innerT = inferExprType(fnTarget.expr, scope);
            if (innerT.kind === "ptr" && innerT.isFnPtr) {
              fnTarget = fnTarget.expr;
            }
          }
          const ctHint = inferExprType(fnTarget, scope);
          const retT =
            ctHint.kind === "ptr"
              ? ctHint.pointee.kind === "ptr"
                ? ctHint.pointee.pointee
                : ctHint.pointee
              : PRIM_TYPES.f64;
          let sretSlot: number | undefined;
          if (retT.kind === "struct") {
            sretSlot = allocLocalSlot(Math.max(1, retT.size), Math.max(1, retT.align));
            emit(VM_OP.LOCAL_ADDR, sretSlot);
          }
          for (const a of expr.args) {
            compileExpr(a, scope);
          }
          const ct = compileExpr(fnTarget, scope);
          emit(VM_OP.CALL_INDIRECT, expr.args.length + (sretSlot !== undefined ? 1 : 0));
          if (sretSlot !== undefined) {
            emit(VM_OP.DROP);
            emit(VM_OP.LOCAL_ADDR, sretSlot);
            return retT;
          }
          if (ct.kind === "ptr") {
            return ct.pointee;
          }
          return PRIM_TYPES.f64;
        }
        case "comma": {
          if (expr.exprs.length === 0) {
            emit(VM_OP.PUSH_I32, 0);
            return PRIM_TYPES.i32;
          }
          for (let i = 0; i < expr.exprs.length - 1; i++) {
            compileExpr(expr.exprs[i]!, scope);
            emit(VM_OP.DROP);
          }
          return compileExpr(expr.exprs[expr.exprs.length - 1]!, scope);
        }
        case "alignof": {
          let alignVal = 4;
          if (expr.targetType) {
            alignVal = resolveCType(registry, expr.targetType).align;
          } else if (expr.targetExpr) {
            alignVal = inferExprType(expr.targetExpr, scope).align;
          }
          emit(VM_OP.PUSH_I32, alignVal);
          return PRIM_TYPES.u32;
        }
        case "generic": {
          const chosen = selectGenericAssociation(expr, scope);
          if (!chosen) {
            emit(VM_OP.PUSH_I32, 0);
            return PRIM_TYPES.i32;
          }
          return compileExpr(chosen, scope);
        }
      }
    }

    function resolveDeclTypeWithDims(s: Extract<CStmt, { kind: "decl" }>): CTypeInfo {
      const baseType = resolveCType(registry, s.varType, s.pointerDepth ?? (s.isPointer ? 1 : 0), s.isFunctionPointer);
      let dims = s.arrayDims ? [...s.arrayDims] : s.arraySize !== undefined ? [s.arraySize] : undefined;
      if (dims && dims.length > 0 && dims[0] === 0) {
        if (s.init?.kind === "string") {
          dims[0] = Math.max(1, unescapeCString(s.init.value).length);
        } else if (s.initItems && s.initItems.length > 0) {
          dims[0] = s.initItems.length;
        } else if (s.initElements && s.initElements.length > 0) {
          dims[0] = s.initElements.length;
        } else {
          dims[0] = 1;
        }
      }
      return applyArrayDims(baseType, dims);
    }

    function compileDeclStmt(s: Extract<CStmt, { kind: "decl" }>, scope: CompileScope): void {
      if (s.vlaSizeExpr !== undefined && !staticVars.has(s.name)) {
        const baseType = resolveCType(
          registry,
          s.varType,
          s.pointerDepth ?? (s.isPointer ? 1 : 0),
          s.isFunctionPointer,
        );
        const elemType = applyArrayDims(baseType, s.arrayDims);
        const ptrType = makePtrType(elemType);
        const offset = allocLocalSlot(4, 4);
        const byteSizeOffset = allocLocalSlot(4, 4);
        const sym: CompiledVarSymbol = {
          name: s.name,
          storage: "local",
          offset,
          type: ptrType,
          isVla: true,
          vlaByteSizeOffset: byteSizeOffset,
        };
        scope.vars.set(s.name, sym);
        allLocals.push(sym);

        const lenT = compileExpr(s.vlaSizeExpr, scope);
        emitConvert(lenT, PRIM_TYPES.i32);
        if (elemType.size !== 1) {
          emit(VM_OP.PUSH_I32, elemType.size);
          emit(VM_OP.I32_MUL);
        }
        emit(VM_OP.LOCAL_ADDR, byteSizeOffset);
        emit(VM_OP.SWAP);
        emit(VM_OP.STORE_I32);
        emit(VM_OP.LOCAL_ADDR, offset);
        emit(VM_OP.LOCAL_ADDR, byteSizeOffset);
        emit(VM_OP.LOAD_U32);
        emit(VM_OP.ALLOCA);
        emit(VM_OP.STORE_I32);
        return;
      }

      const varType = resolveDeclTypeWithDims(s);
      const alignOverride = resolveDeclAlignOverride(s);
      const isStatic = staticVars.has(s.name);
      let sym: CompiledVarSymbol;
      if (isStatic) {
        sym = ensureGlobalSymbol(s.name, varType, { isStatic: true, needsInitGuard: true, alignOverride });
        scope.vars.set(s.name, sym);
      } else {
        const offset = allocLocalSlot(Math.max(1, varType.size), Math.max(1, varType.align, alignOverride));
        sym = { name: s.name, storage: "local", offset, type: varType };
        scope.vars.set(s.name, sym);
        allLocals.push(sym);
      }

      const skipStaticInitLbl = sym.initGuardOffset !== undefined ? newLabel() : undefined;
      if (sym.initGuardOffset !== undefined && skipStaticInitLbl !== undefined) {
        emit(VM_OP.GLOBAL_ADDR, sym.initGuardOffset);
        emit(VM_OP.LOAD_U8);
        emitJump(VM_OP.JMP_IF_NOT_ZERO, skipStaticInitLbl);
        emit(VM_OP.GLOBAL_ADDR, sym.initGuardOffset);
        emit(VM_OP.PUSH_I32, 1);
        emit(VM_OP.STORE_I8);
      }

      if (varType.kind === "array" || varType.kind === "struct") {
        // Zero-initialize aggregate cleanly before writing initializers
        emitSymbolAddr(sym);
        emit(VM_OP.PUSH_I32, 0);
        emit(VM_OP.PUSH_I32, varType.size);
        emit(VM_OP.BUILTIN_MEMSET);
        emit(VM_OP.DROP);

        emitAggregateInit(() => emitSymbolAddr(sym), varType, s.initItems, s.initElements, s.init, scope);
      } else if (s.init !== undefined) {
        if (containsSetjmp(s.init)) {
          const initT = compileExpr(s.init, scope);
          emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
          emit(VM_OP.SWAP);
          emitStoreType(initT);
          emitSymbolAddr(sym);
          emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
          emitLoadType(initT);
          emitConvert(initT, varType);
          emitStoreType(varType);
        } else {
          emitSymbolAddr(sym);
          const initT = compileExpr(s.init, scope);
          emitConvert(initT, varType);
          emitStoreType(varType);
        }
      } else {
        emitSymbolAddr(sym);
        if (varType.kind === "prim" && isFloatPrim(varType.prim)) {
          emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
        } else {
          emit(VM_OP.PUSH_I32, 0);
        }
        emitStoreType(varType);
      }

      if (skipStaticInitLbl !== undefined) {
        bindLabel(skipStaticInitLbl);
      }
    }

    function compileBlock(blockStmts: CStmt[], scope: CompileScope): void {
      for (const s of blockStmts) {
        compileStmt(s, scope);
      }
    }

    function compileStmt(s: CStmt, scope: CompileScope): void {
      if (s.line !== undefined && s.kind !== "func" && s.kind !== "label") {
        fnInfo.stmtScopes.push({ line: s.line, locals: visibleLocalsInScope(scope) });
        emit(VM_OP.ON_STMT, s.line);
      }

      switch (s.kind) {
        case "func":
        case "structDef":
        case "enumDef":
        case "typedef":
          break;

        case "staticAssert": {
          const val = evalConstIntExpr(s.condition, (e) => inferExprType(e, scope));
          if (val === 0) {
            throw new Error(`static_assert failed: ${s.message ?? ""}`);
          }
          break;
        }

        case "block": {
          compileBlock(s.body, { parent: scope, vars: new Map() });
          break;
        }

        case "decl":
          compileDeclStmt(s, scope);
          break;

        case "assign": {
          if (s.target.type === "port") {
            const rt = compileExpr(s.expr, scope);
            emitConvert(rt, PRIM_TYPES.f64);
            emit(VM_OP.WRITE_PORT, getPortId(s.target.portName));
            break;
          }
          if (s.target.type === "subscript") {
            const arrSym = lookupVar(scope, s.target.arrayName);
            if (!arrSym && allowImplicitStateArrays) {
              const lower = s.target.arrayName.toLowerCase();
              if (lower === "statesreal" || lower === "storf" || lower === "s" || lower === "x") {
                const it = compileExpr(s.target.indexExpr, scope);
                emitConvert(it, PRIM_TYPES.i32);
                if (s.op === "=") {
                  const rt = compileExpr(s.expr, scope);
                  emitConvert(rt, PRIM_TYPES.f64);
                } else {
                  emit(VM_OP.DUP);
                  emit(VM_OP.READ_STATE_REAL);
                  const rt = compileExpr(s.expr, scope);
                  emitConvert(rt, PRIM_TYPES.f64);
                  emit(
                    s.op === "+="
                      ? VM_OP.F64_ADD
                      : s.op === "-="
                        ? VM_OP.F64_SUB
                        : s.op === "*="
                          ? VM_OP.F64_MUL
                          : VM_OP.F64_DIV,
                  );
                }
                emit(VM_OP.WRITE_STATE_REAL);
                break;
              }
              if (lower === "statesint" || lower === "stori") {
                const it = compileExpr(s.target.indexExpr, scope);
                emitConvert(it, PRIM_TYPES.i32);
                if (s.op === "=") {
                  const rt = compileExpr(s.expr, scope);
                  emitConvert(rt, PRIM_TYPES.i32);
                } else {
                  emit(VM_OP.DUP);
                  emit(VM_OP.READ_STATE_INT);
                  const rt = compileExpr(s.expr, scope);
                  emitConvert(rt, PRIM_TYPES.i32);
                  emit(
                    s.op === "+="
                      ? VM_OP.I32_ADD
                      : s.op === "-="
                        ? VM_OP.I32_SUB
                        : s.op === "*="
                          ? VM_OP.I32_MUL
                          : VM_OP.I32_DIV_S,
                  );
                }
                emit(VM_OP.WRITE_STATE_INT);
                break;
              }
            }
          }

          const bf =
            s.target.type === "member"
              ? resolveMemberField(
                  { kind: "member", object: s.target.object, field: s.target.field, isArrow: s.target.isArrow },
                  scope,
                )
              : undefined;
          compileAssignToAddress(
            () => {
              switch (s.target.type) {
                case "var":
                  return compileLValueAddr({ kind: "var", name: s.target.name }, scope);
                case "deref":
                  return compileLValueAddr({ kind: "deref", expr: { kind: "var", name: s.target.pointerName } }, scope);
                case "derefExpr":
                  return compileLValueAddr({ kind: "deref", expr: s.target.expr }, scope);
                case "subscript":
                  return compileLValueAddr(
                    { kind: "subscript", arrayName: s.target.arrayName, indexExpr: s.target.indexExpr },
                    scope,
                  );
                case "subscriptExpr":
                  return compileLValueAddr(
                    { kind: "subscript", arrayName: "", baseExpr: s.target.base, indexExpr: s.target.indexExpr },
                    scope,
                  );
                case "member":
                  return compileLValueAddr(
                    { kind: "member", object: s.target.object, field: s.target.field, isArrow: s.target.isArrow },
                    scope,
                  );
                default:
                  return null;
              }
            },
            s.op as CAssignOp,
            s.expr,
            scope,
            false,
            bf,
          );
          break;
        }

        case "call": {
          compileExpr({ kind: "call", callee: s.callee, args: s.args, line: s.line, col: s.col }, scope);
          emit(VM_OP.DROP);
          break;
        }

        case "expr": {
          if (s.expr.kind === "update") {
            compileUpdateExpr(s.expr, scope, false);
          } else {
            compileExpr(s.expr, scope);
            emit(VM_OP.DROP);
          }
          break;
        }

        case "if": {
          const elseLbl = newLabel();
          const endLbl = newLabel();
          const ct = compileExpr(s.condition, scope);
          emitPushTruthiness(ct);
          emitJump(VM_OP.JMP_IF_ZERO, elseLbl);
          compileBlock(s.thenBody, { parent: scope, vars: new Map() });
          if (s.elseBody && s.elseBody.length > 0) {
            emitJump(VM_OP.JMP, endLbl);
            bindLabel(elseLbl);
            compileBlock(s.elseBody, { parent: scope, vars: new Map() });
            bindLabel(endLbl);
          } else {
            bindLabel(elseLbl);
          }
          break;
        }

        case "switch": {
          const endLbl = newLabel();
          breakStack.push(endLbl);

          const dt = compileExpr(s.expr, scope);
          emitConvert(dt, PRIM_TYPES.i32);
          emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
          emit(VM_OP.SWAP);
          emit(VM_OP.STORE_I32);

          const caseLabels = s.cases.map(() => newLabel());
          let defaultLabel: number | undefined;
          for (let i = 0; i < s.cases.length; i++) {
            const c = s.cases[i]!;
            if (c.isDefault && defaultLabel === undefined) {
              defaultLabel = caseLabels[i]!;
            }
            for (const v of c.values) {
              emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
              emit(VM_OP.LOAD_I32);
              const vt = compileExpr(v, scope);
              emitConvert(vt, PRIM_TYPES.i32);
              emit(VM_OP.I32_EQ);
              emitJump(VM_OP.JMP_IF_NOT_ZERO, caseLabels[i]!);
            }
          }
          for (const nc of s.nestedCases ?? []) {
            const nLbl = getGotoLabel(nc.label);
            if (nc.isDefault && defaultLabel === undefined) {
              defaultLabel = nLbl;
            }
            for (const v of nc.values) {
              emit(VM_OP.LOCAL_ADDR, updateScratchOffset);
              emit(VM_OP.LOAD_I32);
              const vt = compileExpr(v, scope);
              emitConvert(vt, PRIM_TYPES.i32);
              emit(VM_OP.I32_EQ);
              emitJump(VM_OP.JMP_IF_NOT_ZERO, nLbl);
            }
          }
          emitJump(VM_OP.JMP, defaultLabel ?? endLbl);

          const switchScope: CompileScope = { parent: scope, vars: new Map() };
          for (let i = 0; i < s.cases.length; i++) {
            bindLabel(caseLabels[i]!);
            compileBlock(s.cases[i]!.body, switchScope);
          }
          bindLabel(endLbl);
          breakStack.pop();
          break;
        }

        case "while": {
          const condLbl = newLabel();
          const endLbl = newLabel();
          continueStack.push(condLbl);
          breakStack.push(endLbl);

          bindLabel(condLbl);
          const ct = compileExpr(s.condition, scope);
          emitPushTruthiness(ct);
          emitJump(VM_OP.JMP_IF_ZERO, endLbl);
          compileBlock(s.body, { parent: scope, vars: new Map() });
          emitJump(VM_OP.JMP, condLbl);

          bindLabel(endLbl);
          breakStack.pop();
          continueStack.pop();
          break;
        }

        case "doWhile": {
          const bodyLbl = newLabel();
          const condLbl = newLabel();
          const endLbl = newLabel();
          continueStack.push(condLbl);
          breakStack.push(endLbl);

          bindLabel(bodyLbl);
          compileBlock(s.body, { parent: scope, vars: new Map() });
          bindLabel(condLbl);
          const ct = compileExpr(s.condition, scope);
          emitPushTruthiness(ct);
          emitJump(VM_OP.JMP_IF_NOT_ZERO, bodyLbl);

          bindLabel(endLbl);
          breakStack.pop();
          continueStack.pop();
          break;
        }

        case "for": {
          const forScope: CompileScope = { parent: scope, vars: new Map() };
          if (s.init) compileStmt(s.init, forScope);

          const condLbl = newLabel();
          const stepLbl = newLabel();
          const endLbl = newLabel();
          continueStack.push(stepLbl);
          breakStack.push(endLbl);

          bindLabel(condLbl);
          if (s.condition) {
            const ct = compileExpr(s.condition, forScope);
            emitPushTruthiness(ct);
            emitJump(VM_OP.JMP_IF_ZERO, endLbl);
          }
          compileBlock(s.body, { parent: forScope, vars: new Map() });
          bindLabel(stepLbl);
          if (s.step) compileStmt(s.step, forScope);
          emitJump(VM_OP.JMP, condLbl);

          bindLabel(endLbl);
          breakStack.pop();
          continueStack.pop();
          break;
        }

        case "break":
          if (breakStack.length > 0) {
            emitJump(VM_OP.JMP, breakStack[breakStack.length - 1]!);
          }
          break;

        case "continue":
          if (continueStack.length > 0) {
            emitJump(VM_OP.JMP, continueStack[continueStack.length - 1]!);
          }
          break;

        case "label":
          bindLabel(getGotoLabel(s.name));
          break;

        case "goto":
          emitJump(VM_OP.JMP, getGotoLabel(s.target));
          break;

        case "return": {
          if (sretOffset !== undefined) {
            if (s.expr) {
              if (isComplexType(fnInfo.returnType) && !isComplexType(inferExprType(s.expr, scope))) {
                const rt = compileExpr(s.expr, scope);
                emitConvert(rt, PRIM_TYPES.f64);
                emit(VM_OP.LOCAL_ADDR, sretOffset);
                emit(VM_OP.LOAD_U32);
                emit(VM_OP.SWAP);
                emit(VM_OP.STORE_F64);
                emit(VM_OP.LOCAL_ADDR, sretOffset);
                emit(VM_OP.LOAD_U32);
                emit(VM_OP.PUSH_I32, 8);
                emit(VM_OP.I32_ADD);
                emit(VM_OP.PUSH_F64_POOL, internF64(0.0));
                emit(VM_OP.STORE_F64);
              } else {
                emit(VM_OP.LOCAL_ADDR, sretOffset);
                emit(VM_OP.LOAD_U32);
                const rt = compileLValueAddr(s.expr, scope);
                if (rt) {
                  emit(VM_OP.MEMCPY_IMM, fnInfo.returnType.size);
                } else {
                  emit(VM_OP.DROP);
                }
              }
            }
            emit(VM_OP.RET_VOID);
            break;
          }
          if (s.expr && fnInfo && !(fnInfo.returnType.kind === "prim" && fnInfo.returnType.prim === "void")) {
            const rt = compileExpr(s.expr, scope);
            emitConvert(rt, fnInfo.returnType);
            emit(VM_OP.RET);
          } else {
            if (s.expr) {
              compileExpr(s.expr, scope);
              emit(VM_OP.DROP);
            }
            emit(VM_OP.RET_VOID);
          }
          break;
        }
      }
    }

    if (globalInits) {
      for (const g of globalInits) {
        const gSym = globalByName.get(g.name);
        if (!gSym) continue;
        if (g.init === undefined && !g.initItems?.length && !g.initElements?.length) continue;
        emitAggregateInit(() => emitSymbolAddr(gSym), gSym.type, g.initItems, g.initElements, g.init, rootScope);
      }
    }

    compileBlock(bodyStmts, rootScope);

    // Fallback return at end of function
    if (!isEntryTrampoline) {
      if ((fnInfo.returnType.kind === "prim" && fnInfo.returnType.prim === "void") || sretOffset !== undefined) {
        emit(VM_OP.RET_VOID);
      } else {
        emit(VM_OP.PUSH_I32, 0);
        emit(VM_OP.RET);
      }
      fnInfo.locals = allLocals;
      fnInfo.frameSize = Math.max(16, alignUp(localCursor, 16));
    } else {
      fnInfo.locals = allLocals;
      fnInfo.frameSize = Math.max(16, alignUp(localCursor, 16));
      emit(VM_OP.HALT);
    }
  }

  // Allocate global variables when in translation unit mode
  const globalDeclInitList: Extract<CStmt, { kind: "decl" }>[] = [];
  if (!useTopLevelEntry) {
    const definedGlobalNames = new Set(
      nonFuncStmts
        .filter((s): s is Extract<CStmt, { kind: "decl" }> => s.kind === "decl" && !s.isExtern)
        .map((s) => s.name),
    );
    const resolveGlobalTypeWithDims = (s: Extract<CStmt, { kind: "decl" }>): CTypeInfo => {
      const baseType = resolveCType(registry, s.varType, s.pointerDepth ?? (s.isPointer ? 1 : 0), s.isFunctionPointer);
      const dims = s.arrayDims ? [...s.arrayDims] : s.arraySize !== undefined ? [s.arraySize] : undefined;
      if (dims && dims.length > 0 && dims[0] === 0) {
        if (s.init?.kind === "string") dims[0] = Math.max(1, unescapeCString(s.init.value).length);
        else if (s.initItems && s.initItems.length > 0) dims[0] = s.initItems.length;
        else if (s.initElements && s.initElements.length > 0) dims[0] = s.initElements.length;
        else dims[0] = 1;
      }
      return applyArrayDims(baseType, dims);
    };
    for (const s of nonFuncStmts) {
      if (s.kind === "staticAssert") {
        const val = evalConstIntExpr(s.condition);
        if (val === 0) {
          throw new Error(`static_assert failed: ${s.message ?? ""}`);
        }
        continue;
      }
      if (s.kind === "decl") {
        if (s.isExtern && definedGlobalNames.has(s.name)) continue;
        const gType = resolveGlobalTypeWithDims(s);
        const alignOverride = resolveDeclAlignOverride(s);
        ensureGlobalSymbol(s.name, gType, { isStatic: true, needsInitGuard: false, alignOverride });
        if (
          !s.isExtern &&
          (s.init !== undefined ||
            (s.initItems && s.initItems.length > 0) ||
            (s.initElements && s.initElements.length > 0))
        ) {
          globalDeclInitList.push(s);
        }
      }
    }
  }

  // Compile all user functions
  for (let i = 0; i < funcStmts.length; i++) {
    compileFunctionContext(functions[i]!, funcStmts[i]!.body, false, false);
  }

  let entryPc = 0;
  let entryFrameSize = 16;

  if (useTopLevelEntry) {
    const topFn: CompiledFuncInfo = {
      index: functions.length,
      name: "__top_step",
      entryPc: 0,
      frameSize: 16,
      returnType: PRIM_TYPES.void,
      params: [],
      locals: [],
      stmtScopes: [],
    };
    compileFunctionContext(topFn, nonFuncStmts, true, true);
    functions.push(topFn);
    funcByName.set(topFn.name, topFn);
    entryPc = topFn.entryPc;
    entryFrameSize = topFn.frameSize;
  } else if (entryFuncStmt) {
    const targetFn = funcByName.get(entryFuncStmt.name)!;
    // Compile optional one-time global initializer helper using full aggregate & expression lowering
    let globalInitFn: CompiledFuncInfo | undefined;
    if (globalDeclInitList.length > 0) {
      globalInitFn = {
        index: functions.length,
        name: "__init_globals",
        entryPc: 0,
        frameSize: 16,
        returnType: PRIM_TYPES.void,
        params: [],
        locals: [],
        stmtScopes: [],
      };
      compileFunctionContext(globalInitFn, [], false, false, globalDeclInitList);
      functions.push(globalInitFn);
      funcByName.set(globalInitFn.name, globalInitFn);
    }

    // Generate entry trampoline: initialize globals once, push entry params from .data, CALL targetFn, HALT
    entryPc = insns.length >> 1;
    entryFrameSize = 64;

    if (globalInitFn) {
      const globalInitGuard = allocData(1, 1);
      const skipGlobLbl = newLabel();
      emit(VM_OP.GLOBAL_ADDR, globalInitGuard);
      emit(VM_OP.LOAD_U8);
      emitJump(VM_OP.JMP_IF_NOT_ZERO, skipGlobLbl);
      emit(VM_OP.GLOBAL_ADDR, globalInitGuard);
      emit(VM_OP.PUSH_I32, 1);
      emit(VM_OP.STORE_I8);
      emit(VM_OP.CALL, globalInitFn.index);
      emit(VM_OP.DROP);
      bindLabel(skipGlobLbl);
    }

    if (targetFn.returnType.kind === "struct") {
      const dummySret = allocData(Math.max(4, targetFn.returnType.size), Math.max(4, targetFn.returnType.align));
      emit(VM_OP.GLOBAL_ADDR, dummySret);
    }

    // Reserve parameter transfer slots in .data and emit CALL targetFn
    for (const p of targetFn.params) {
      const pointee = p.type.kind === "ptr" ? p.type.pointee : undefined;
      const pSym = ensureGlobalSymbol(`__param__${p.name}`, p.type, {
        isPointerParam: p.type.kind === "ptr",
        ...(pointee ? { pointeeType: pointee } : {}),
      });
      if (pSym.pointerTargetOffset !== undefined) {
        const dv = new DataView(dataBytes.buffer);
        dv.setUint32(pSym.offset, VM_MEM.DATA_BASE + pSym.pointerTargetOffset, true);
      }
      entryParamGlobals.set(p.name, pSym);
      emit(VM_OP.GLOBAL_ADDR, pSym.offset);
      emitLoadType(p.type);
    }
    emit(VM_OP.CALL, targetFn.index);
    emit(VM_OP.DROP);
    emit(VM_OP.HALT);
  }

  // Patch all branch / goto targets
  for (const p of patchList) {
    const target = labelPc.get(p.label);
    if (target === undefined) {
      throw new Error(`Unresolved label id ${p.label} in C bytecode compiler`);
    }
    insns[p.pc * 2 + 1] = target;
  }

  // Assemble .rodata segment
  const rodata = new Uint8Array(rodataSize);
  let rOff = 0;
  for (const chunk of rodataChunks) {
    rodata.set(chunk, rOff);
    rOff += chunk.length;
  }

  return {
    insns: Int32Array.from(insns),
    insnCount: insns.length >> 1,
    f64Pool: Float64Array.from(f64Pool),
    i64Pool: BigInt64Array.from(i64Pool),
    rodata,
    dataInit: dataBytes.slice(0, dataCursor),
    functions,
    funcByName,
    ...(entryFuncStmt ? { entryFuncName: entryFuncStmt.name } : {}),
    entryPc,
    entryFrameSize,
    globals,
    globalByName,
    entryParamGlobals,
    hostCallNames,
    portNames,
    portIdByName,
    staticVarNames: staticVars,
  };
}
