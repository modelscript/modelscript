// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Safety Rules for C (M8400–M8432).
 *
 * Pure WASM GLR CST-based analyzer with lexical scoping, type inference,
 * structured control-flow analysis, format-string validation, and zero regexes.
 */

import { collectWasmSyntaxErrors, getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync, type SyntaxNode } from "../../src-gen/bindings.js";
import { CErrorCode } from "../errors.js";
import { C_STD_LIB_HEADERS, C_STD_LIB_PROFILES } from "../stdlib/c-std-lib-data.js";
import {
  type CFuncMacroDef,
  evalMacroStringExpr,
  isDigit,
  isHexDigit,
  isOctDigit,
  type ParsedNumber,
  parseNumberLiteral,
  preprocessCSource,
  splitWhitespace,
} from "./preprocess.js";

export type CDiagnosticTag = "unnecessary" | "deprecated";

export interface CDiagnosticRelatedInformation {
  message: string;
  uri?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface CEmitOptions {
  endNode?: SyntaxNode | null | undefined;
  tags?: CDiagnosticTag[] | undefined;
  relatedInformation?: CDiagnosticRelatedInformation[] | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
}

export interface CDiagnostic {
  code: number;
  rule: string;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  tags?: CDiagnosticTag[] | undefined;
  relatedInformation?: CDiagnosticRelatedInformation[] | undefined;
}

export interface CExternalTypes {
  typedefs?: Map<string, CTypeInfo> | Record<string, CTypeInfo> | undefined;
  structs?:
    | Map<string, Map<string, CTypeInfo>>
    | Record<string, Map<string, CTypeInfo> | Record<string, CTypeInfo>>
    | undefined;
  enumDefs?: Map<string, Set<string>> | Record<string, Set<string> | string[]> | undefined;
  enumConstants?: Map<string, number> | Record<string, number> | undefined;
}

export interface CHeaderSymbols {
  externalTypes: {
    typedefs: Map<string, CTypeInfo>;
    structs: Map<string, Map<string, CTypeInfo>>;
    enumDefs: Map<string, Set<string>>;
    enumConstants: Map<string, number>;
  };
  externalFunctions: Map<string, FuncSig>;
  externalGlobals: Map<string, VarSymbol>;
  externalMacros: Map<string, string>;
  externalFuncMacros?: Map<string, CFuncMacroDef> | undefined;
  includedStdHeaders?: Set<string> | undefined;
}

export interface FormalCAnalysisFacts {
  intervals?: Map<string, { min: number; max: number }> | undefined;
  unreachableLines?: Set<number> | undefined;
  intervalsByLine?: Map<number, Map<string, { min: number; max: number }>> | undefined;
}

export interface CLintOptions {
  declaredBounds?: Record<string, number> | undefined;
  externalTypes?: CExternalTypes | Map<string, CTypeInfo> | undefined;
  externalFunctions?: Map<string, FuncSig> | Record<string, FuncSig> | undefined;
  externalGlobals?: Map<string, VarSymbol> | Record<string, VarSymbol> | undefined;
  externalMacros?: Map<string, string> | Record<string, string> | undefined;
  externalFuncMacros?: Map<string, CFuncMacroDef> | Record<string, CFuncMacroDef> | undefined;
  includedStdHeaders?: Set<string> | string[] | undefined;
  freestanding?: boolean | undefined;
  formalFacts?: FormalCAnalysisFacts | undefined;
}

// ---------------------------------------------------------------------------
// String literal measurement (zero regex)
// ---------------------------------------------------------------------------

function measureCStringLiteralBytes(rawLiteral: string): number {
  const inner = unquoteStringLiteral(rawLiteral);
  let bytes = 0;
  let i = 0;
  while (i < inner.length) {
    const ch = inner.charCodeAt(i);
    if (ch === 92) {
      // '\'
      i++;
      if (i >= inner.length) break;
      const esc = inner.charCodeAt(i);
      if (esc === 120) {
        // '\xHH'
        i++;
        while (i < inner.length && isHexDigit(inner.charCodeAt(i))) i++;
        bytes++;
      } else if (isOctDigit(esc)) {
        const octStart = i;
        let octLen = 0;
        while (i < inner.length && octLen < 3 && isOctDigit(inner.charCodeAt(i))) {
          i++;
          octLen++;
        }
        const octVal = Number.parseInt(inner.slice(octStart, i), 8);
        if (octVal === 0) break; // embedded NUL terminates C string
        bytes++;
      } else {
        i++;
        bytes++;
      }
    } else {
      i++;
      bytes++;
    }
  }
  return bytes;
}

function unquoteStringLiteral(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.charCodeAt(0) === 34 && s.charCodeAt(s.length - 1) === 34) {
    return s.slice(1, -1);
  }
  return s;
}

// ---------------------------------------------------------------------------
// Type model & symbol table
// ---------------------------------------------------------------------------

type CBaseKind =
  "void" | "bool" | "char" | "int" | "float" | "double" | "struct" | "union" | "enum" | "fnptr" | "unknown";

export interface CTypeInfo {
  base: CBaseKind;
  name: string;
  displayName?: string | undefined;
  isUnsigned: boolean;
  isSigned: boolean;
  bits: 8 | 16 | 32 | 64;
  pointerDepth: number;
  isArray: boolean;
  arrayBound?: number | undefined;
  isConst: boolean;
  pointeeConst: boolean;
  isFunctionPointer?: boolean | undefined;
}

export interface VarSymbol {
  name: string;
  type: CTypeInfo;
  initialized: boolean;
  isNullPtr: boolean;
  constValue: number | null;
  readCount: number;
  isParam: boolean;
  isLocal: boolean;
  isStatic: boolean;
  isExternal?: boolean | undefined;
  isStdlib?: boolean | undefined;
  allocActive?: boolean | undefined;
  allocLine?: number | undefined;
  allocCol?: number | undefined;
  allocAliasOf?: VarSymbol | null | undefined;
  pointsToLocal?: string | null | undefined;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
}

export interface FuncSig {
  name: string;
  returnType: CTypeInfo;
  params: CTypeInfo[];
  isVariadic: boolean;
  hasDefinition: boolean;
  hasPrototype: boolean;
  isStatic?: boolean | undefined;
  isInline?: boolean | undefined;
  referenced?: boolean | undefined;
  isStdlib?: boolean | undefined;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
}

function makeUnknownType(): CTypeInfo {
  return {
    base: "unknown",
    name: "unknown",
    isUnsigned: false,
    isSigned: false,
    bits: 32,
    pointerDepth: 0,
    isArray: false,
    isConst: false,
    pointeeConst: false,
  };
}

function makeVoidType(): CTypeInfo {
  return {
    base: "void",
    name: "void",
    isUnsigned: false,
    isSigned: false,
    bits: 32,
    pointerDepth: 0,
    isArray: false,
    isConst: false,
    pointeeConst: false,
  };
}

function makeIntType(isUnsigned = false, bits: 8 | 16 | 32 | 64 = 32, name?: string): CTypeInfo {
  return {
    base: "int",
    name: name ?? (isUnsigned ? "unsigned int" : "int"),
    isUnsigned,
    isSigned: !isUnsigned,
    bits,
    pointerDepth: 0,
    isArray: false,
    isConst: false,
    pointeeConst: false,
  };
}

function makeFloatType(bits: 32 | 64 = 64): CTypeInfo {
  return {
    base: bits === 32 ? "float" : "double",
    name: bits === 32 ? "float" : "double",
    isUnsigned: false,
    isSigned: false,
    bits,
    pointerDepth: 0,
    isArray: false,
    isConst: false,
    pointeeConst: false,
  };
}

function isFloatingType(t: CTypeInfo): boolean {
  return t.pointerDepth === 0 && !t.isArray && (t.base === "float" || t.base === "double");
}

function isIntegerLikeType(t: CTypeInfo): boolean {
  return (
    t.pointerDepth === 0 &&
    !t.isArray &&
    (t.base === "int" || t.base === "char" || t.base === "bool" || t.base === "enum")
  );
}

function isPointerLikeType(t: CTypeInfo): boolean {
  return t.pointerDepth > 0 || t.isArray || t.base === "fnptr";
}

function formatTypeForDisplay(t: CTypeInfo): string {
  if (t.isFunctionPointer) return t.name;
  const baseName = t.displayName ?? t.name;
  const ptr = t.pointerDepth;
  const stars = ptr > 0 ? " " + "*".repeat(ptr) : "";
  const arr = t.isArray ? "[]" : "";
  const qual = t.pointeeConst ? "const " : "";
  return `${qual}${baseName}${stars}${arr}`.trim();
}

function normalizeParamSigType(t: CTypeInfo): string {
  if (t.isFunctionPointer) return "fnptr";
  const ptr = t.pointerDepth + (t.isArray ? 1 : 0);
  const base = t.isUnsigned ? `unsigned ${t.base === "int" && t.bits === 64 ? "long" : t.name}` : t.name;
  return `${base}${ptr > 0 ? "*".repeat(ptr) : ""}`.trim();
}

const STANDARD_LIBRARY_IDENTIFIERS = new Set<string>([
  "NULL",
  "true",
  "false",
  "stdin",
  "stdout",
  "stderr",
  "EOF",
  "INT_MAX",
  "INT_MIN",
  "UINT_MAX",
  "LONG_MAX",
  "LONG_MIN",
  "FLT_MAX",
  "DBL_MAX",
  "M_PI",
  "TIME",
  "DT",
  "FIRST_STEP",
  // Standard I/O & string & memory & math & concurrency
  "printf",
  "fprintf",
  "sprintf",
  "snprintf",
  "vprintf",
  "vfprintf",
  "scanf",
  "fscanf",
  "sscanf",
  "puts",
  "fputs",
  "putchar",
  "getchar",
  "fgets",
  "fopen",
  "fread",
  "fwrite",
  "fclose",
  "fflush",
  "fseek",
  "ftell",
  "feof",
  "ferror",
  "malloc",
  "calloc",
  "realloc",
  "free",
  "memcpy",
  "memmove",
  "memset",
  "memcmp",
  "strlen",
  "strcpy",
  "strncpy",
  "strcmp",
  "strncmp",
  "strcat",
  "strncat",
  "strchr",
  "strstr",
  "atoi",
  "atol",
  "atof",
  "strtol",
  "strtod",
  "abs",
  "labs",
  "fabs",
  "fabsf",
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "atan2",
  "sinh",
  "cosh",
  "tanh",
  "exp",
  "log",
  "log10",
  "sqrt",
  "pow",
  "fmin",
  "fmax",
  "floor",
  "ceil",
  "round",
  "exit",
  "abort",
  "assert",
  "va_start",
  "va_end",
  "va_copy",
  "va_arg",
  "__disable_irq",
  "__enable_irq",
  "taskENTER_CRITICAL",
  "taskEXIT_CRITICAL",
  "pthread_mutex_lock",
  "pthread_mutex_unlock",
]);

const PRINTF_FAMILY = new Map<string, number>([
  ["printf", 0],
  ["fprintf", 1],
  ["sprintf", 1],
  ["snprintf", 2],
]);

const SCANF_FAMILY = new Map<string, number>([
  ["scanf", 0],
  ["fscanf", 1],
  ["sscanf", 1],
]);

// ---------------------------------------------------------------------------
// CST Unwrapping & Type Extraction Helpers
// ---------------------------------------------------------------------------

function unwrapExpr(node: SyntaxNode | null): SyntaxNode | null {
  let cur = node;
  while (cur && cur.type === "Expression") {
    cur = cur.namedChildren[0] ?? null;
  }
  return cur;
}

function unwrapParensAndExpr(node: SyntaxNode | null): SyntaxNode | null {
  let cur = unwrapExpr(node);
  while (cur) {
    if (cur.type === "Expression") {
      cur = cur.namedChildren[0] ?? null;
      continue;
    }
    if (cur.type === "PostfixExpression") {
      cur = cur.namedChildren[0] ?? null;
      continue;
    }
    if (cur.type === "UnaryExpression") {
      // Only unwrap pass-through UnaryExpression -> PostfixExpression
      const hasOpToken = cur.children.some((c) => !c.isNamed && c.text !== "(" && c.text !== ")");
      if (!hasOpToken && cur.namedChildren.length === 1) {
        cur = cur.namedChildren[0] ?? null;
        continue;
      }
      break;
    }
    if (cur.type === "PrimaryExpression") {
      const inner = cur.childForFieldName("expression");
      if (inner) {
        cur = unwrapExpr(inner);
        continue;
      }
      break;
    }
    break;
  }
  return cur;
}

function getBinaryOperator(node: SyntaxNode): string {
  const left = node.childForFieldName("left");
  const right = node.childForFieldName("right");
  for (const ch of node.children) {
    if (!ch.isNamed) {
      if (left && ch.startOffset < left.endOffset) continue;
      if (right && ch.startOffset >= right.startOffset) continue;
      return ch.text;
    }
  }
  return "";
}

function getUnaryOperator(node: SyntaxNode): string {
  for (const ch of node.children) {
    if (!ch.isNamed && ch.text !== "(" && ch.text !== ")") {
      return ch.text;
    }
  }
  return "";
}

function extractDeclaratorInfo(declNode: SyntaxNode | null): {
  name: string;
  nameNode: SyntaxNode | null;
  pointerDepth: number;
  pointerConst: boolean;
  isArray: boolean;
  arraySizeNode: SyntaxNode | null;
  isFunction: boolean;
  isFunctionPointer: boolean;
  returnsFnPtr: boolean;
  paramsNode: SyntaxNode | null;
} {
  let pointerDepth = 0;
  let pointerConst = false;
  let isArray = false;
  let arraySizeNode: SyntaxNode | null = null;
  let isFunction = false;
  let isFunctionPointer = false;
  let returnsFnPtr = false;
  let paramsNode: SyntaxNode | null = null;
  let name = "";
  let nameNode: SyntaxNode | null = null;

  function walkDecl(n: SyntaxNode | null): void {
    if (!n) return;
    if (n.type === "Declarator") {
      for (const ch of n.children) {
        if (!ch.isNamed && ch.text === "*") {
          pointerDepth++;
          pointerConst = false; // subsequent const qualifies the pointer itself
        } else if (ch.type === "TypeQualifier" && ch.text.trim() === "const") {
          if (pointerDepth > 0) pointerConst = true;
        } else if (ch.isNamed) {
          walkDecl(ch);
        }
      }
      return;
    }
    if (n.type === "VariableDeclarator") {
      const id = n.childForFieldName("name") ?? n.namedChildren[0] ?? null;
      if (id) {
        name = id.text.trim();
        nameNode = id;
      }
      return;
    }
    if (n.type === "ArrayDeclarator") {
      isArray = true;
      const id = n.childForFieldName("name") ?? n.namedChildren.find((c) => c.type === "IDENTIFIER") ?? null;
      if (id) {
        name = id.text.trim();
        nameNode = id;
      }
      arraySizeNode = n.childForFieldName("size") ?? null;
      return;
    }
    if (n.type === "FunctionDeclarator" || n.type === "FuncReturningFuncPtrDeclarator") {
      isFunction = true;
      if (n.type === "FuncReturningFuncPtrDeclarator") {
        returnsFnPtr = true;
      }
      const id = n.childForFieldName("name") ?? n.namedChildren.find((c) => c.type === "IDENTIFIER") ?? null;
      if (id) {
        name = id.text.trim();
        nameNode = id;
      }
      paramsNode = n.childForFieldName("parameters") ?? n.namedChildren.find((c) => c.type === "ParameterList") ?? null;
      return;
    }
    if (n.type === "FunctionPointerDeclarator") {
      isFunctionPointer = true;
      pointerDepth++;
      const id = n.childForFieldName("name") ?? n.namedChildren.find((c) => c.type === "IDENTIFIER") ?? null;
      if (id) {
        name = id.text.trim();
        nameNode = id;
      }
      paramsNode = n.childForFieldName("parameters") ?? n.namedChildren.find((c) => c.type === "ParameterList") ?? null;
      return;
    }
    if (n.type === "AbstractDeclarator") {
      for (const ch of n.children) {
        if (!ch.isNamed && ch.text === "*") {
          pointerDepth++;
        }
      }
      if (n.children.some((c) => !c.isNamed && c.text === "[")) {
        isArray = true;
      }
      return;
    }
    if (n.type === "IDENTIFIER") {
      name = n.text.trim();
      nameNode = n;
    }
  }

  walkDecl(declNode);
  return {
    name,
    nameNode,
    pointerDepth,
    pointerConst,
    isArray,
    arraySizeNode,
    isFunction,
    isFunctionPointer,
    returnsFnPtr,
    paramsNode,
  };
}

// ---------------------------------------------------------------------------
// Core Linter Engine
// ---------------------------------------------------------------------------

class CSourceLinter {
  readonly diagnostics: CDiagnostic[] = [];
  private readonly scopes: Map<string, VarSymbol>[] = [new Map()];
  private readonly typedefs = new Map<string, CTypeInfo>();
  private readonly structs = new Map<string, Map<string, CTypeInfo>>();
  private readonly enums = new Set<string>();
  private readonly enumDefs = new Map<string, Set<string>>();
  private readonly enumConstants = new Map<string, number>();
  private readonly functions = new Map<string, FuncSig>();
  private readonly macros: Set<string>;
  private readonly macroValues: Map<string, string>;
  private readonly funcMacros: Map<string, CFuncMacroDef>;
  private readonly includedStdHeaders: Set<string>;
  private readonly declaredBounds: Record<string, number>;
  private readonly source: string;
  private readonly suppressDiags: boolean;
  private readonly formalFacts?: FormalCAnalysisFacts | undefined;

  private currentFunctionName: string | null = null;
  private currentReturnType: CTypeInfo | null = null;
  private reportedUndeclaredInFn = new Set<string>();
  private reportedDiagnostics = new Set<string>();

  constructor(
    source: string,
    macros: Set<string>,
    macroValues: Map<string, string>,
    funcMacros: Map<string, CFuncMacroDef>,
    includedStdHeaders: Set<string>,
    options: CLintOptions,
    suppressDiags = false,
  ) {
    this.source = source;
    this.macros = macros;
    this.macroValues = macroValues;
    this.funcMacros = funcMacros;
    this.includedStdHeaders = includedStdHeaders;
    this.declaredBounds = { ...(options.declaredBounds ?? {}) };
    this.suppressDiags = suppressDiags;
    this.formalFacts = options.formalFacts;
    this.seedStdlibHeaders(includedStdHeaders);
    this.seedExternalSymbols(options);
    if (options.freestanding && !suppressDiags) {
      for (const headerName of includedStdHeaders) {
        const profile = C_STD_LIB_PROFILES[headerName];
        if (profile && profile !== "freestanding") {
          this.emit(
            CErrorCode.HOSTED_HEADER_IN_FREESTANDING,
            CErrorCode.HOSTED_HEADER_IN_FREESTANDING.message(headerName),
            null,
            1,
            1,
          );
        }
      }
    }
  }

  private mergeStdHeaderSymbols(syms: CHeaderSymbols, visited: Set<string>): void {
    const topScope = this.scopes[0]!;
    for (const [k, v] of syms.externalTypes.typedefs.entries()) {
      if (!this.typedefs.has(k)) {
        this.typedefs.set(k, { ...v });
      }
    }
    for (const [sName, fMap] of syms.externalTypes.structs.entries()) {
      let existing = this.structs.get(sName);
      if (!existing) {
        existing = new Map<string, CTypeInfo>();
        this.structs.set(sName, existing);
      }
      for (const [fn, ft] of fMap.entries()) {
        if (!existing.has(fn)) {
          existing.set(fn, { ...ft });
        }
      }
    }
    for (const [eName, members] of syms.externalTypes.enumDefs.entries()) {
      let existing = this.enumDefs.get(eName);
      if (!existing) {
        existing = new Set<string>();
        this.enumDefs.set(eName, existing);
      }
      for (const m of members) {
        existing.add(m);
        this.enums.add(m);
      }
    }
    for (const [cName, cVal] of syms.externalTypes.enumConstants.entries()) {
      if (!this.enumConstants.has(cName)) {
        this.enumConstants.set(cName, cVal);
      }
      this.enums.add(cName);
    }
    for (const [fnName, sig] of syms.externalFunctions.entries()) {
      if (!this.functions.has(fnName)) {
        this.functions.set(fnName, {
          ...sig,
          returnType: { ...sig.returnType },
          params: sig.params.map((p) => ({ ...p })),
          isStdlib: true,
        });
      }
    }
    for (const [gName, sym] of syms.externalGlobals.entries()) {
      if (!topScope.has(gName)) {
        topScope.set(gName, {
          ...sym,
          type: { ...sym.type },
          initialized: true,
          isLocal: false,
          isParam: false,
          isExternal: true,
          isStdlib: true,
          allocActive: false,
          allocAliasOf: null,
        });
      }
    }
    if (syms.includedStdHeaders) {
      for (const depHeader of syms.includedStdHeaders) {
        if (!visited.has(depHeader) && !stdHeaderSymbolBuilding.has(depHeader)) {
          visited.add(depHeader);
          const depSyms = getStdCHeaderSymbols(depHeader);
          if (depSyms) this.mergeStdHeaderSymbols(depSyms, visited);
        }
      }
    }
  }

  private seedStdlibHeaders(headers: Set<string>): void {
    if (headers.size === 0) return;
    const topScope = this.scopes[0]!;

    const voidType = makeVoidType();
    const intType = makeIntType(false, 32, "int");
    const sizeType = makeIntType(true, 64, "size_t");
    const floatType = makeFloatType(32);
    const doubleType = makeFloatType(64);
    const boolType: CTypeInfo = {
      base: "bool",
      name: "bool",
      isUnsigned: true,
      isSigned: false,
      bits: 8,
      pointerDepth: 0,
      isArray: false,
      isConst: false,
      pointeeConst: false,
    };
    const voidPtr: CTypeInfo = { ...voidType, pointerDepth: 1 };

    const addGlobal = (name: string, type: CTypeInfo, constValue: number | null = null, isNullPtr = false): void => {
      if (!topScope.has(name)) {
        topScope.set(name, {
          name,
          type,
          initialized: true,
          isNullPtr,
          constValue,
          readCount: 0,
          isParam: false,
          isLocal: false,
          isStatic: false,
          isExternal: true,
          isStdlib: true,
          line: 1,
          col: 1,
        });
      }
    };

    const addTypedef = (name: string, type: CTypeInfo): void => {
      if (!this.typedefs.has(name)) {
        this.typedefs.set(name, { ...type, displayName: name });
      }
    };

    // Merge cleanroom header CST symbols first
    const visited = new Set<string>();
    for (const h of headers) {
      if (visited.has(h) || stdHeaderSymbolBuilding.has(h)) continue;
      visited.add(h);
      const syms = getStdCHeaderSymbols(h);
      if (syms) {
        this.mergeStdHeaderSymbols(syms, visited);
      }
    }

    // Seed built-in primitive typedefs & compile-time constant semantics
    if (
      headers.has("stddef.h") ||
      headers.has("stdio.h") ||
      headers.has("stdlib.h") ||
      headers.has("string.h") ||
      headers.has("unistd.h")
    ) {
      addTypedef("size_t", sizeType);
      addGlobal("NULL", voidPtr, 0, true);
    }

    if (headers.has("stdbool.h")) {
      addTypedef("bool", boolType);
      addGlobal("true", { ...boolType, isConst: true }, 1, false);
      addGlobal("false", { ...boolType, isConst: true }, 0, false);
    }

    if (headers.has("stdint.h") || headers.has("inttypes.h")) {
      addTypedef("int8_t", makeIntType(false, 8, "int8_t"));
      addTypedef("int16_t", makeIntType(false, 16, "int16_t"));
      addTypedef("int32_t", makeIntType(false, 32, "int32_t"));
      addTypedef("int64_t", makeIntType(false, 64, "int64_t"));
      addTypedef("uint8_t", makeIntType(true, 8, "uint8_t"));
      addTypedef("uint16_t", makeIntType(true, 16, "uint16_t"));
      addTypedef("uint32_t", makeIntType(true, 32, "uint32_t"));
      addTypedef("uint64_t", makeIntType(true, 64, "uint64_t"));
      addTypedef("size_t", sizeType);

      const intConst = { ...intType, isConst: true };
      const u32Const = { ...makeIntType(true, 32, "uint32_t"), isConst: true };
      const i64Const = { ...makeIntType(false, 64, "int64_t"), isConst: true };
      const u64Const = { ...makeIntType(true, 64, "uint64_t"), isConst: true };
      addGlobal("INT8_MIN", intConst, -128);
      addGlobal("INT8_MAX", intConst, 127);
      addGlobal("UINT8_MAX", intConst, 255);
      addGlobal("INT16_MIN", intConst, -32768);
      addGlobal("INT16_MAX", intConst, 32767);
      addGlobal("UINT16_MAX", intConst, 65535);
      addGlobal("INT32_MIN", intConst, -2147483648);
      addGlobal("INT32_MAX", intConst, 2147483647);
      addGlobal("UINT32_MAX", u32Const, 4294967295);
      addGlobal("INT64_MIN", i64Const, -(2 ** 63));
      addGlobal("INT64_MAX", i64Const, Number.MAX_SAFE_INTEGER);
      addGlobal("UINT64_MAX", u64Const, Number.MAX_SAFE_INTEGER);
    }

    if (headers.has("stdio.h")) {
      addGlobal("EOF", { ...intType, isConst: true }, -1);
      addGlobal("BUFSIZ", { ...intType, isConst: true }, 8192);
      addGlobal("SEEK_SET", { ...intType, isConst: true }, 0);
      addGlobal("SEEK_CUR", { ...intType, isConst: true }, 1);
      addGlobal("SEEK_END", { ...intType, isConst: true }, 2);
    }

    if (headers.has("stdlib.h")) {
      addGlobal("EXIT_SUCCESS", { ...intType, isConst: true }, 0);
      addGlobal("EXIT_FAILURE", { ...intType, isConst: true }, 1);
    }

    if (headers.has("math.h")) {
      addGlobal("M_PI", { ...doubleType, isConst: true }, Math.PI);
      addGlobal("INFINITY", { ...floatType, isConst: true }, Number.POSITIVE_INFINITY);
      addGlobal("NAN", { ...floatType, isConst: true }, Number.NaN);
    }
  }

  private seedExternalSymbols(options: CLintOptions): void {
    const extTypes = options.externalTypes;
    if (extTypes) {
      if (extTypes instanceof Map) {
        for (const [k, v] of extTypes.entries()) {
          this.typedefs.set(k, { ...v });
        }
      } else {
        if (extTypes.typedefs) {
          const tdEntries =
            extTypes.typedefs instanceof Map ? extTypes.typedefs.entries() : Object.entries(extTypes.typedefs);
          for (const [k, v] of tdEntries) {
            this.typedefs.set(k, { ...v });
          }
        }
        if (extTypes.structs) {
          const stEntries =
            extTypes.structs instanceof Map ? extTypes.structs.entries() : Object.entries(extTypes.structs);
          for (const [sName, fields] of stEntries) {
            const fMap = new Map<string, CTypeInfo>();
            const fEntries = fields instanceof Map ? fields.entries() : Object.entries(fields);
            for (const [fn, ft] of fEntries) {
              fMap.set(fn, { ...ft });
            }
            this.structs.set(sName, fMap);
          }
        }
        if (extTypes.enumDefs) {
          const edEntries =
            extTypes.enumDefs instanceof Map ? extTypes.enumDefs.entries() : Object.entries(extTypes.enumDefs);
          for (const [eName, members] of edEntries) {
            const mSet = new Set<string>(members);
            this.enumDefs.set(eName, mSet);
            for (const m of mSet) this.enums.add(m);
          }
        }
        if (extTypes.enumConstants) {
          const ecEntries =
            extTypes.enumConstants instanceof Map
              ? extTypes.enumConstants.entries()
              : Object.entries(extTypes.enumConstants);
          for (const [cName, cVal] of ecEntries) {
            this.enumConstants.set(cName, cVal);
            this.enums.add(cName);
          }
        }
      }
    }

    if (options.externalFunctions) {
      const fnEntries =
        options.externalFunctions instanceof Map
          ? options.externalFunctions.entries()
          : Object.entries(options.externalFunctions);
      for (const [fnName, sig] of fnEntries) {
        this.functions.set(fnName, {
          ...sig,
          returnType: { ...sig.returnType },
          params: sig.params.map((p) => ({ ...p })),
          hasDefinition: false,
          hasPrototype: true,
        });
      }
    }

    if (options.externalGlobals) {
      const gEntries =
        options.externalGlobals instanceof Map
          ? options.externalGlobals.entries()
          : Object.entries(options.externalGlobals);
      const topScope = this.scopes[0]!;
      for (const [gName, sym] of gEntries) {
        topScope.set(gName, {
          ...sym,
          type: { ...sym.type },
          initialized: true,
          isLocal: false,
          isParam: false,
          isExternal: true,
          allocActive: false,
          allocAliasOf: null,
        });
        if (sym.type.isArray && sym.type.arrayBound !== undefined) {
          this.declaredBounds[gName] = sym.type.arrayBound;
        }
      }
    }
  }

  public exportHeaderSymbols(macroValues: Map<string, string>): CHeaderSymbols {
    const typedefs = new Map<string, CTypeInfo>();
    for (const [k, v] of this.typedefs.entries()) typedefs.set(k, { ...v });

    const structs = new Map<string, Map<string, CTypeInfo>>();
    for (const [sName, fMap] of this.structs.entries()) {
      const cloned = new Map<string, CTypeInfo>();
      for (const [fn, ft] of fMap.entries()) cloned.set(fn, { ...ft });
      structs.set(sName, cloned);
    }

    const enumDefs = new Map<string, Set<string>>();
    for (const [eName, mSet] of this.enumDefs.entries()) {
      enumDefs.set(eName, new Set(mSet));
    }

    const enumConstants = new Map<string, number>(this.enumConstants);

    const externalFunctions = new Map<string, FuncSig>();
    for (const [fnName, sig] of this.functions.entries()) {
      if (sig.isStdlib) continue;
      externalFunctions.set(fnName, {
        ...sig,
        returnType: { ...sig.returnType },
        params: sig.params.map((p) => ({ ...p })),
        hasDefinition: false,
        hasPrototype: true,
      });
    }

    const externalGlobals = new Map<string, VarSymbol>();
    for (const [gName, sym] of this.scopes[0]!.entries()) {
      if (sym.isStdlib) continue;
      externalGlobals.set(gName, {
        ...sym,
        type: { ...sym.type },
        isExternal: true,
      });
    }

    const externalMacros = new Map<string, string>();
    for (const name of this.macros) {
      externalMacros.set(name, macroValues.get(name) ?? "");
    }

    const externalFuncMacros = new Map<string, CFuncMacroDef>();
    for (const [mName, def] of this.funcMacros.entries()) {
      externalFuncMacros.set(mName, { ...def, params: [...def.params] });
    }

    return {
      externalTypes: { typedefs, structs, enumDefs, enumConstants },
      externalFunctions,
      externalGlobals,
      externalMacros,
      externalFuncMacros,
      includedStdHeaders: new Set(this.includedStdHeaders),
    };
  }

  private emit(
    entry: { code: number; rule: string; severity: "error" | "warning" | "info" | "hint" },
    message: string,
    node?: SyntaxNode | null,
    explicitLineOrOptions?: number | CEmitOptions,
    explicitCol?: number,
    options?: CEmitOptions,
  ): void {
    if (this.suppressDiags) return;
    const opts =
      typeof explicitLineOrOptions === "object" && explicitLineOrOptions !== null ? explicitLineOrOptions : options;
    const explicitLine = typeof explicitLineOrOptions === "number" ? explicitLineOrOptions : undefined;
    const endTarget = opts?.endNode ?? node ?? null;

    const line = explicitLine ?? (node ? node.startPosition.row + 1 : undefined);
    const col = explicitCol ?? (node ? node.startPosition.column + 1 : undefined);
    const endLine = opts?.endLine ?? (endTarget ? endTarget.endPosition.row + 1 : undefined);
    const endCol = opts?.endCol ?? (endTarget ? endTarget.endPosition.column + 1 : undefined);
    const startOffset = opts?.startOffset ?? (node ? node.startIndex : undefined);
    const endOffset = opts?.endOffset ?? (endTarget ? endTarget.endIndex : undefined);

    const key = `${entry.code}:${line ?? 0}:${message}`;
    if (this.reportedDiagnostics.has(key)) return;
    this.reportedDiagnostics.add(key);
    this.diagnostics.push({
      code: entry.code,
      rule: entry.rule,
      severity: entry.severity,
      message,
      ...(line !== undefined ? { line } : {}),
      ...(col !== undefined ? { col } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(endCol !== undefined ? { endCol } : {}),
      ...(startOffset !== undefined ? { startOffset } : {}),
      ...(endOffset !== undefined ? { endOffset } : {}),
      ...(opts?.tags !== undefined && opts.tags.length > 0 ? { tags: opts.tags } : {}),
      ...(opts?.relatedInformation !== undefined && opts.relatedInformation.length > 0
        ? { relatedInformation: opts.relatedInformation }
        : {}),
    });
  }

  private isInFunction(): boolean {
    return this.currentFunctionName !== null;
  }

  private pushScope(): void {
    this.scopes.push(new Map());
  }

  private popScope(): void {
    const popped = this.scopes.pop();
    if (!popped) return;
    for (const sym of popped.values()) {
      if (sym.isLocal && !sym.isParam && sym.readCount === 0) {
        this.emit(CErrorCode.UNUSED_VARIABLE, CErrorCode.UNUSED_VARIABLE.message(sym.name), null, sym.line, sym.col, {
          tags: ["unnecessary"],
          ...(sym.endLine !== undefined ? { endLine: sym.endLine } : {}),
          ...(sym.endCol !== undefined ? { endCol: sym.endCol } : {}),
          ...(sym.startOffset !== undefined ? { startOffset: sym.startOffset } : {}),
          ...(sym.endOffset !== undefined ? { endOffset: sym.endOffset } : {}),
        });
      }
      if (sym.isLocal && !sym.isParam && sym.allocActive) {
        this.emit(
          CErrorCode.MEMORY_LEAK,
          CErrorCode.MEMORY_LEAK.message(sym.name),
          null,
          sym.allocLine ?? sym.line,
          sym.allocCol ?? sym.col,
        );
        sym.allocActive = false;
      }
    }
  }

  private lookupVar(name: string): VarSymbol | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const found = this.scopes[i]!.get(name);
      if (found) return found;
    }
    return undefined;
  }

  private declareVar(sym: VarSymbol): void {
    const current = this.scopes[this.scopes.length - 1]!;
    const existing = current.get(sym.name);
    if (existing) {
      if (existing.isExternal) {
        // Allow local TU definition or redeclaration of header-imported extern symbol
        current.set(sym.name, sym);
        return;
      }
      this.emit(
        CErrorCode.DUPLICATE_DECLARATION,
        CErrorCode.DUPLICATE_DECLARATION.message(sym.name),
        null,
        sym.line,
        sym.col,
        {
          ...(sym.endLine !== undefined ? { endLine: sym.endLine } : {}),
          ...(sym.endCol !== undefined ? { endCol: sym.endCol } : {}),
          ...(sym.startOffset !== undefined ? { startOffset: sym.startOffset } : {}),
          ...(sym.endOffset !== undefined ? { endOffset: sym.endOffset } : {}),
        },
      );
      return;
    }
    if (this.scopes.length > 1) {
      for (let i = this.scopes.length - 2; i >= 0; i--) {
        if (this.scopes[i]!.has(sym.name)) {
          this.emit(
            CErrorCode.VARIABLE_SHADOWING,
            CErrorCode.VARIABLE_SHADOWING.message(sym.name),
            null,
            sym.line,
            sym.col,
            {
              ...(sym.endLine !== undefined ? { endLine: sym.endLine } : {}),
              ...(sym.endCol !== undefined ? { endCol: sym.endCol } : {}),
              ...(sym.startOffset !== undefined ? { startOffset: sym.startOffset } : {}),
              ...(sym.endOffset !== undefined ? { endOffset: sym.endOffset } : {}),
            },
          );
          break;
        }
      }
    }
    current.set(sym.name, sym);
  }

  // -------------------------------------------------------------------------
  // Type parsing from CST
  // -------------------------------------------------------------------------

  private parseTypeFromParts(
    typeSpecNode: SyntaxNode | null,
    qualifiers: SyntaxNode[],
    declNode: SyntaxNode | null,
    resolvedBaseType?: CTypeInfo,
  ): CTypeInfo {
    let isBaseConst = false;
    for (const q of qualifiers) {
      if (q.text.trim() === "const") isBaseConst = true;
    }

    const baseInfo = resolvedBaseType ?? this.resolveTypeSpecifier(typeSpecNode);
    const declInfo = extractDeclaratorInfo(declNode);

    if (declInfo.isFunctionPointer) {
      return {
        base: "fnptr",
        name: `${baseInfo.name} (*)()`,
        isUnsigned: false,
        isSigned: false,
        bits: 64,
        pointerDepth: declInfo.pointerDepth,
        isArray: false,
        isConst: declInfo.pointerConst,
        pointeeConst: isBaseConst,
        isFunctionPointer: true,
      };
    }

    const totalPtr = baseInfo.pointerDepth + declInfo.pointerDepth;
    let isConst = baseInfo.isConst;
    let pointeeConst = baseInfo.pointeeConst;

    if (totalPtr > 0) {
      if (isBaseConst) pointeeConst = true;
      if (declInfo.pointerConst) isConst = true;
    } else if (isBaseConst) {
      isConst = true;
    }

    let arrayBound = baseInfo.arrayBound;
    if (declInfo.isArray && declInfo.arraySizeNode) {
      const sz = this.evalConstExpr(declInfo.arraySizeNode);
      if (sz !== null && Number.isInteger(sz) && sz >= 0) {
        arrayBound = sz;
      }
    }

    return {
      ...baseInfo,
      pointerDepth: totalPtr,
      isArray: baseInfo.isArray || declInfo.isArray,
      arrayBound,
      isConst,
      pointeeConst,
    };
  }

  private resolveTypeSpecifier(typeSpec: SyntaxNode | null): CTypeInfo {
    if (!typeSpec) return makeUnknownType();
    const inner = typeSpec.type === "TypeSpecifier" ? (typeSpec.namedChildren[0] ?? typeSpec) : typeSpec;

    if (inner.type === "PrimitiveType") {
      const words = splitWhitespace(inner.text);
      const hasUnsigned = words.includes("unsigned");
      const hasSigned = words.includes("signed");
      const hasLong = words.includes("long");
      const hasShort = words.includes("short");
      const hasDouble = words.includes("double");
      const hasFloat = words.includes("float");
      const hasChar = words.includes("char");
      const hasVoid = words.includes("void");

      if (hasVoid) return makeVoidType();
      if (hasDouble) return makeFloatType(64);
      if (hasFloat || words.includes("float32_t")) return makeFloatType(32);
      if (words.includes("float64_t")) return makeFloatType(64);
      if (words.includes("bool") || words.includes("_Bool")) {
        return {
          base: "bool",
          name: words.includes("_Bool") ? "_Bool" : "bool",
          isUnsigned: true,
          isSigned: false,
          bits: 8,
          pointerDepth: 0,
          isArray: false,
          isConst: false,
          pointeeConst: false,
        };
      }
      if (hasChar) {
        return {
          base: "char",
          name: hasUnsigned ? "unsigned char" : hasSigned ? "signed char" : "char",
          isUnsigned: hasUnsigned,
          isSigned: hasSigned,
          bits: 8,
          pointerDepth: 0,
          isArray: false,
          isConst: false,
          pointeeConst: false,
        };
      }
      if (words.includes("uint8_t")) return makeIntType(true, 8, "uint8_t");
      if (words.includes("uint16_t")) return makeIntType(true, 16, "uint16_t");
      if (words.includes("uint32_t")) return makeIntType(true, 32, "uint32_t");
      if (words.includes("uint64_t") || words.includes("size_t")) {
        return makeIntType(true, 64, words.includes("size_t") ? "size_t" : "uint64_t");
      }
      if (words.includes("int8_t")) return makeIntType(false, 8, "int8_t");
      if (words.includes("int16_t")) return makeIntType(false, 16, "int16_t");
      if (words.includes("int32_t")) return makeIntType(false, 32, "int32_t");
      if (words.includes("int64_t")) return makeIntType(false, 64, "int64_t");

      const bits: 8 | 16 | 32 | 64 = hasShort ? 16 : hasLong ? 64 : 32;
      return makeIntType(hasUnsigned, bits, words.join(" "));
    }

    if (inner.type === "StructSpecifier" || inner.type === "UnionSpecifier") {
      const kind = inner.type === "StructSpecifier" ? "struct" : "union";
      const nameNode = inner.childForFieldName("name");
      const tag = nameNode?.text.trim() ?? `(anonymous#${inner.startOffset})`;
      const fullName = `${kind} ${tag}`;
      const body =
        inner.childForFieldName("body") ?? inner.namedChildren.find((c) => c.type === "StructDeclarationList") ?? null;
      if (body) {
        this.registerStructFields(fullName, body);
      }
      return {
        base: kind,
        name: fullName,
        isUnsigned: false,
        isSigned: false,
        bits: 64,
        pointerDepth: 0,
        isArray: false,
        isConst: false,
        pointeeConst: false,
      };
    }

    if (inner.type === "EnumSpecifier") {
      const nameNode = inner.childForFieldName("name");
      const tag = nameNode?.text.trim() ?? `(anonymous#${inner.startOffset})`;
      const fullName = `enum ${tag}`;
      const body =
        inner.childForFieldName("body") ?? inner.namedChildren.find((c) => c.type === "EnumeratorList") ?? null;
      if (body) {
        let members = this.enumDefs.get(fullName);
        if (!members) {
          members = new Set<string>();
          this.enumDefs.set(fullName, members);
        }
        let nextVal = 0;
        for (const en of body.namedChildren) {
          if (en.type === "Enumerator") {
            const enName = en.childForFieldName("name")?.text.trim();
            const valNode = en.childForFieldName("value");
            if (valNode) {
              const v = this.evalConstExpr(valNode);
              if (v !== null && Number.isInteger(v)) nextVal = v;
            }
            if (enName) {
              this.enums.add(enName);
              members.add(enName);
              this.enumConstants.set(enName, nextVal);
              nextVal++;
            }
          }
        }
      }
      return {
        base: "enum",
        name: fullName,
        isUnsigned: false,
        isSigned: true,
        bits: 32,
        pointerDepth: 0,
        isArray: false,
        isConst: false,
        pointeeConst: false,
      };
    }

    if (inner.type === "TypedefName") {
      const id = inner.childForFieldName("name")?.text.trim() ?? inner.text.trim();
      const resolved = this.typedefs.get(id);
      if (resolved) return { ...resolved };
      return {
        base: "unknown",
        name: id,
        isUnsigned: false,
        isSigned: false,
        bits: 32,
        pointerDepth: 0,
        isArray: false,
        isConst: false,
        pointeeConst: false,
      };
    }

    return makeUnknownType();
  }

  private registerStructFields(structName: string, body: SyntaxNode): void {
    let fieldMap = this.structs.get(structName);
    if (!fieldMap) {
      fieldMap = new Map<string, CTypeInfo>();
      this.structs.set(structName, fieldMap);
    }
    for (const fd of body.namedChildren) {
      if (fd.type !== "StructFieldDeclaration") continue;
      const quals = fd.namedChildren.filter((c) => c.type === "TypeQualifier");
      const typeSpec = fd.childForFieldName("type") ?? fd.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
      const list =
        fd.childForFieldName("declarators") ?? fd.namedChildren.find((c) => c.type === "StructDeclaratorList") ?? null;
      if (!list) continue;
      for (const sd of list.namedChildren) {
        const innerDecl =
          sd.type === "StructDeclarator" ? (sd.namedChildren.find((c) => c.type === "Declarator") ?? null) : sd;
        const info = extractDeclaratorInfo(innerDecl);
        if (info.name) {
          fieldMap.set(info.name, this.parseTypeFromParts(typeSpec, quals, innerDecl));
        }
      }
    }
  }

  private getFormalInterval(node: SyntaxNode | null): { min: number; max: number } | undefined {
    const n = unwrapParensAndExpr(node);
    if (!n) return undefined;

    if (n.type === "PrimaryExpression") {
      const nameNode = n.childForFieldName("name");
      if (nameNode) {
        const id = nameNode.text.trim();
        const line = n.startPosition.row + 1;
        const lineIv = this.formalFacts?.intervalsByLine?.get(line)?.get(id);
        if (lineIv && Number.isFinite(lineIv.min) && Number.isFinite(lineIv.max)) {
          return lineIv;
        }
        const globalIv = this.formalFacts?.intervals?.get(id);
        if (globalIv && Number.isFinite(globalIv.min) && Number.isFinite(globalIv.max)) {
          return globalIv;
        }
      }
      const cval = this.evalConstExpr(n);
      if (cval !== null && Number.isFinite(cval)) {
        return { min: cval, max: cval };
      }
      return undefined;
    }

    if (n.type === "NUMBER") {
      const cval = this.evalConstExpr(n);
      return cval !== null && Number.isFinite(cval) ? { min: cval, max: cval } : undefined;
    }

    if (n.type === "CastExpression") {
      return this.getFormalInterval(n.childForFieldName("value"));
    }

    if (n.type === "UnaryExpression") {
      const op = getUnaryOperator(n);
      const inner = this.getFormalInterval(n.childForFieldName("operand"));
      if (!inner) return undefined;
      if (op === "-") return { min: -inner.max, max: -inner.min };
      if (op === "+") return inner;
      return undefined;
    }

    if (n.type === "BinaryExpression") {
      const op = getBinaryOperator(n);
      const l = this.getFormalInterval(n.childForFieldName("left"));
      const r = this.getFormalInterval(n.childForFieldName("right"));
      if (!l || !r) return undefined;
      switch (op) {
        case "+":
          return { min: l.min + r.min, max: l.max + r.max };
        case "-":
          return { min: l.min - r.max, max: l.max - r.min };
        case "*": {
          const prods = [l.min * r.min, l.min * r.max, l.max * r.min, l.max * r.max];
          return { min: Math.min(...prods), max: Math.max(...prods) };
        }
        case "/": {
          if (r.min <= 0 && r.max >= 0) return undefined;
          const quots = [l.min / r.min, l.min / r.max, l.max / r.min, l.max / r.max];
          return { min: Math.min(...quots), max: Math.max(...quots) };
        }
        default:
          return undefined;
      }
    }

    return undefined;
  }

  private emitSemanticUnreachableDiags(): void {
    const unreachable = this.formalFacts?.unreachableLines;
    if (!unreachable || unreachable.size === 0) return;

    const lines = this.source.split("\n");
    const lineOffsets: number[] = [];
    let offset = 0;
    for (const l of lines) {
      lineOffsets.push(offset);
      offset += l.length + 1;
    }

    const sortedLines = [...unreachable].sort((a, b) => a - b);
    for (const lineNum of sortedLines) {
      if (lineNum < 1 || lineNum > lines.length) continue;
      const alreadyFlagged = this.diagnostics.some(
        (d) =>
          d.code === CErrorCode.UNREACHABLE_CODE.code &&
          d.line !== undefined &&
          lineNum >= d.line &&
          lineNum <= (d.endLine ?? d.line),
      );
      if (alreadyFlagged) continue;

      const rawLine = lines[lineNum - 1] ?? "";
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed === "{" || trimmed === "}" || trimmed === "};") continue;

      const firstNonWs = rawLine.search(/\S/);
      const col = firstNonWs >= 0 ? firstNonWs + 1 : 1;
      const endCol = rawLine.length + 1;
      const lineStart = lineOffsets[lineNum - 1] ?? 0;

      this.emit(CErrorCode.UNREACHABLE_CODE, CErrorCode.UNREACHABLE_CODE.message(), null, lineNum, col, {
        endLine: lineNum,
        endCol,
        startOffset: lineStart + Math.max(0, firstNonWs),
        endOffset: lineStart + rawLine.length,
        tags: ["unnecessary"],
      });
    }
  }

  // -------------------------------------------------------------------------
  // Constant expression evaluation (for M8402, M8403, M8418)
  // -------------------------------------------------------------------------

  private evalConstExpr(node: SyntaxNode | null): number | null {
    const n = unwrapParensAndExpr(node);
    if (!n) return null;

    if (n.type === "PrimaryExpression") {
      const numNode = n.childForFieldName("number");
      if (numNode) {
        const parsed = parseNumberLiteral(numNode.text);
        return parsed.valid && !Number.isNaN(parsed.value) ? parsed.value : null;
      }
      const charNode = n.childForFieldName("char");
      if (charNode) {
        const txt = charNode.text.trim();
        if (txt.length >= 3 && txt.charCodeAt(0) === 39 && txt.charCodeAt(txt.length - 1) === 39) {
          const inner = txt.slice(1, -1);
          if (inner.length === 1) return inner.charCodeAt(0);
          if (inner === "\\0") return 0;
          if (inner === "\\n") return 10;
          if (inner === "\\t") return 9;
        }
        return null;
      }
      const nameNode = n.childForFieldName("name");
      if (nameNode) {
        const id = nameNode.text.trim();
        if (id === "NULL") return 0;
        if (this.enumConstants.has(id)) return this.enumConstants.get(id)!;
        const sym = this.lookupVar(id);
        if (sym && sym.type.isConst && sym.constValue !== null) {
          return sym.constValue;
        }
        const macroRes = this.evalMacroNumeric(id);
        if (macroRes.valid) return macroRes.value;
        return null;
      }
      return null;
    }

    if (n.type === "NUMBER") {
      const parsed = parseNumberLiteral(n.text);
      return parsed.valid && !Number.isNaN(parsed.value) ? parsed.value : null;
    }

    if (n.type === "UnaryExpression") {
      const op = getUnaryOperator(n);
      const operand = n.childForFieldName("operand");
      if (!operand) return null;
      const v = this.evalConstExpr(operand);
      if (v === null) return null;
      if (op === "-") return -v;
      if (op === "+") return v;
      if (op === "!") return v === 0 ? 1 : 0;
      if (op === "~") return ~Math.trunc(v);
      return null;
    }

    if (n.type === "CastExpression") {
      const valNode = n.childForFieldName("value");
      return this.evalConstExpr(valNode);
    }

    if (n.type === "BinaryExpression") {
      const op = getBinaryOperator(n);
      const l = this.evalConstExpr(n.childForFieldName("left"));
      const r = this.evalConstExpr(n.childForFieldName("right"));
      if (l === null || r === null) return null;
      switch (op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r === 0 ? null : l / r;
        case "%":
          return r === 0 ? null : Math.trunc(l) % Math.trunc(r);
        case "<<":
          return Math.trunc(l) << Math.trunc(r);
        case ">>":
          return Math.trunc(l) >> Math.trunc(r);
        case "&":
          return Math.trunc(l) & Math.trunc(r);
        case "|":
          return Math.trunc(l) | Math.trunc(r);
        case "^":
          return Math.trunc(l) ^ Math.trunc(r);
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
        default:
          return null;
      }
    }

    if (n.type === "ConditionalExpression") {
      const c = this.evalConstExpr(n.childForFieldName("condition"));
      if (c === null) return null;
      return c !== 0
        ? this.evalConstExpr(n.childForFieldName("consequence"))
        : this.evalConstExpr(n.childForFieldName("alternative"));
    }

    return null;
  }

  private evalMacroNumeric(name: string): ParsedNumber {
    const body = this.macroValues.get(name);
    if (body === undefined || body.length === 0) {
      return { valid: false, value: 0, isFloat: false, isUnsigned: false, isLong: false };
    }
    return evalMacroStringExpr(body, this.macros, this.macroValues, false);
  }

  private isNullPointerExpr(node: SyntaxNode | null): boolean {
    const n = unwrapParensAndExpr(node);
    if (!n) return false;
    if (n.type === "PrimaryExpression") {
      const nameNode = n.childForFieldName("name");
      if (nameNode) {
        const id = nameNode.text.trim();
        if (id === "NULL") return true;
        const sym = this.lookupVar(id);
        if (sym && sym.isNullPtr) return true;
        const macroRes = this.evalMacroNumeric(id);
        if (macroRes.valid && !macroRes.isFloat && macroRes.value === 0) return true;
      }
      const numNode = n.childForFieldName("number");
      if (numNode) {
        const p = parseNumberLiteral(numNode.text);
        return p.valid && !p.isFloat && p.value === 0;
      }
    }
    if (n.type === "CastExpression") {
      return this.isNullPointerExpr(n.childForFieldName("value"));
    }
    return false;
  }

  private isNonNegativeIntConstantExpr(node: SyntaxNode | null): boolean {
    const n = unwrapParensAndExpr(node);
    if (!n) return false;
    const t = this.inferExprTypeReadOnly(n);
    if (isFloatingType(t)) return false;
    const val = this.evalConstExpr(n);
    return val !== null && Number.isInteger(val) && val >= 0;
  }

  // Pure type inference without emitting diagnostics/side effects (used for sign-compare / format checks)
  private inferExprTypeReadOnly(node: SyntaxNode | null): CTypeInfo {
    return this.analyzeExpression(node, { readMode: false, emitDiags: false });
  }

  // -------------------------------------------------------------------------
  // Top-level & Function traversal
  // -------------------------------------------------------------------------

  public collectHeaderSymbols(root: SyntaxNode): void {
    for (const child of root.namedChildren) {
      if (child.type === "FunctionDefinition") {
        this.recordFunctionSignatureOnly(child);
      } else if (child.type === "Declaration") {
        this.visitDeclaration(child, false);
      }
    }
  }

  private recordFunctionSignatureOnly(fnNode: SyntaxNode): void {
    const quals = fnNode.namedChildren.filter((c) => c.type === "TypeQualifier");
    const retSpec =
      fnNode.childForFieldName("returnType") ?? fnNode.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
    const decl =
      fnNode.childForFieldName("declarator") ??
      fnNode.namedChildren.find(
        (c) => c.type === "FunctionDeclarator" || c.type === "FuncReturningFuncPtrDeclarator",
      ) ??
      null;
    const declInfo = extractDeclaratorInfo(decl);
    const fnName = declInfo.name;
    if (!fnName) return;

    let retPtrDepth = declInfo.returnsFnPtr ? 1 : 0;
    let passedReturnType = false;
    for (const ch of fnNode.children) {
      if (ch === retSpec) {
        passedReturnType = true;
      } else if (ch === decl) {
        break;
      } else if (passedReturnType && !ch.isNamed && ch.text === "*") {
        retPtrDepth++;
      }
    }
    const retType = this.parseTypeFromParts(retSpec, quals, null);
    if (retPtrDepth > 0) {
      retType.pointerDepth += retPtrDepth;
      if (retType.isConst) {
        retType.pointeeConst = true;
        retType.isConst = false;
      }
    }

    const { params, isVariadic } = this.extractParameters(declInfo.paramsNode);
    if (!this.functions.has(fnName)) {
      this.functions.set(fnName, {
        name: fnName,
        returnType: retType,
        params: params.map((p) => p.type),
        isVariadic,
        hasDefinition: false,
        hasPrototype: true,
        line: fnNode.startPosition.row + 1,
        col: fnNode.startPosition.column + 1,
      });
    }
  }

  public run(root: SyntaxNode): void {
    // M8400: Syntax errors from WASM GLR CST
    const syntaxErrors = collectWasmSyntaxErrors(root);
    for (const err of syntaxErrors) {
      this.emit(
        CErrorCode.SYNTAX_ERROR,
        CErrorCode.SYNTAX_ERROR.message(err.message),
        null,
        err.startLine,
        err.startColumn,
        {
          endLine: err.endLine,
          endCol: err.endColumn,
        },
      );
    }
    if (syntaxErrors.length === 0 && root.hasError) {
      this.emit(
        CErrorCode.SYNTAX_ERROR,
        CErrorCode.SYNTAX_ERROR.message("incomplete or invalid C construct"),
        null,
        root.endPosition.row + 1,
        Math.max(1, root.endPosition.column),
      );
    }

    // Track sequential assignments at top-level for M8406
    const topDeps = new Map<string, Set<string>>();

    for (const child of root.namedChildren) {
      if (child.type === "FunctionDefinition") {
        this.visitFunctionDefinition(child);
      } else if (child.type === "Declaration") {
        this.visitDeclaration(child, false);
      } else if (child.type === "Statement") {
        this.visitStatement(child, topDeps);
      }
    }

    this.checkAlgebraicCycles(topDeps);

    // M8432: Unused static functions defined in translation unit
    for (const sig of this.functions.values()) {
      if (sig.hasDefinition && sig.isStatic && !sig.isInline && !sig.referenced) {
        this.emit(
          CErrorCode.UNUSED_STATIC_FUNCTION,
          CErrorCode.UNUSED_STATIC_FUNCTION.message(sig.name),
          null,
          sig.line,
          sig.col,
          {
            tags: ["unnecessary"],
            ...(sig.endLine !== undefined ? { endLine: sig.endLine } : {}),
            ...(sig.endCol !== undefined ? { endCol: sig.endCol } : {}),
            ...(sig.startOffset !== undefined ? { startOffset: sig.startOffset } : {}),
            ...(sig.endOffset !== undefined ? { endOffset: sig.endOffset } : {}),
          },
        );
      }
    }

    this.emitSemanticUnreachableDiags();
  }

  private checkAlgebraicCycles(depGraph: Map<string, Set<string>>): void {
    for (const [a, bSet] of depGraph.entries()) {
      for (const b of bSet) {
        if (depGraph.get(b)?.has(a) && a < b) {
          this.emit(CErrorCode.ALGEBRAIC_CYCLE, CErrorCode.ALGEBRAIC_CYCLE.message(`${a} <-> ${b}`));
        }
      }
    }
  }

  private extractParameters(paramsNode: SyntaxNode | null): {
    params: {
      name: string;
      type: CTypeInfo;
      line: number;
      col: number;
      endLine: number;
      endCol: number;
      startOffset: number;
      endOffset: number;
    }[];
    isVariadic: boolean;
  } {
    const params: {
      name: string;
      type: CTypeInfo;
      line: number;
      col: number;
      endLine: number;
      endCol: number;
      startOffset: number;
      endOffset: number;
    }[] = [];
    if (!paramsNode) return { params, isVariadic: false };
    const isVariadic = paramsNode.children.some((c) => !c.isNamed && c.text === "...");
    const paramDecls = paramsNode.namedChildren.filter((c) => c.type === "ParameterDeclaration");
    if (paramDecls.length === 1 && !isVariadic) {
      const only = paramDecls[0]!;
      const hasDecl = Boolean(only.childForFieldName("declarator") ?? only.childForFieldName("abstractDeclarator"));
      const ts = only.childForFieldName("type");
      if (!hasDecl && ts && ts.text.trim() === "void") {
        return { params: [], isVariadic: false };
      }
    }
    for (const p of paramDecls) {
      const quals = p.namedChildren.filter((c) => c.type === "TypeQualifier");
      const typeSpec = p.childForFieldName("type") ?? p.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
      const decl = p.childForFieldName("declarator") ?? p.childForFieldName("abstractDeclarator") ?? null;
      const declInfo = extractDeclaratorInfo(decl);
      const pType = this.parseTypeFromParts(typeSpec, quals, decl);
      const pNode = declInfo.nameNode ?? p;
      params.push({
        name: declInfo.name,
        type: pType,
        line: pNode.startPosition.row + 1,
        col: pNode.startPosition.column + 1,
        endLine: pNode.endPosition.row + 1,
        endCol: pNode.endPosition.column + 1,
        startOffset: pNode.startIndex,
        endOffset: pNode.endIndex,
      });
    }
    return { params, isVariadic };
  }

  private checkPrototypeVsSignature(fnName: string, sig: FuncSig, node: SyntaxNode): void {
    const prev = this.functions.get(fnName);
    if (!prev) return;

    if (prev.params.length !== sig.params.length || prev.isVariadic !== sig.isVariadic) {
      this.emit(
        CErrorCode.PROTOTYPE_MISMATCH,
        CErrorCode.PROTOTYPE_MISMATCH.message(
          fnName,
          `${prev.params.length} parameter(s)`,
          `${sig.params.length} parameter(s)`,
        ),
        node,
      );
      return;
    }

    const prevRet = normalizeParamSigType(prev.returnType);
    const curRet = normalizeParamSigType(sig.returnType);
    if (prevRet !== curRet) {
      this.emit(CErrorCode.PROTOTYPE_MISMATCH, CErrorCode.PROTOTYPE_MISMATCH.message(fnName, prevRet, curRet), node);
      return;
    }

    for (let i = 0; i < prev.params.length; i++) {
      const pt = normalizeParamSigType(prev.params[i]!);
      const ct = normalizeParamSigType(sig.params[i]!);
      if (pt !== ct) {
        this.emit(CErrorCode.PROTOTYPE_MISMATCH, CErrorCode.PROTOTYPE_MISMATCH.message(fnName, pt, ct), node);
        return;
      }
    }
  }

  private visitFunctionDefinition(fnNode: SyntaxNode): void {
    const isStatic = fnNode.namedChildren.some((c) => c.type === "StorageClassSpecifier" && c.text.trim() === "static");
    const isInline = fnNode.namedChildren.some((c) => c.type === "FunctionSpecifier" && c.text.trim() === "inline");
    const quals = fnNode.namedChildren.filter((c) => c.type === "TypeQualifier");
    const retSpec =
      fnNode.childForFieldName("returnType") ?? fnNode.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
    const decl =
      fnNode.childForFieldName("declarator") ??
      fnNode.namedChildren.find(
        (c) => c.type === "FunctionDeclarator" || c.type === "FuncReturningFuncPtrDeclarator",
      ) ??
      null;
    const declInfo = extractDeclaratorInfo(decl);
    const fnName = declInfo.name;

    // Count return pointer asterisks directly on FunctionDefinition
    let retPtrDepth = declInfo.returnsFnPtr ? 1 : 0;
    let passedReturnType = false;
    for (const ch of fnNode.children) {
      if (ch === retSpec) {
        passedReturnType = true;
      } else if (ch === decl) {
        break;
      } else if (passedReturnType && !ch.isNamed && ch.text === "*") {
        retPtrDepth++;
      }
    }
    const retType = this.parseTypeFromParts(retSpec, quals, null);
    if (retPtrDepth > 0) {
      retType.pointerDepth += retPtrDepth;
      if (retType.isConst) {
        retType.pointeeConst = true;
        retType.isConst = false;
      }
    }

    const { params, isVariadic } = this.extractParameters(declInfo.paramsNode);
    const fnTargetNode = declInfo.nameNode ?? fnNode;
    const sig: FuncSig = {
      name: fnName,
      returnType: retType,
      params: params.map((p) => p.type),
      isVariadic,
      hasDefinition: true,
      hasPrototype: false,
      isStatic,
      isInline,
      referenced: false,
      line: fnTargetNode.startPosition.row + 1,
      col: fnTargetNode.startPosition.column + 1,
      endLine: fnTargetNode.endPosition.row + 1,
      endCol: fnTargetNode.endPosition.column + 1,
      startOffset: fnTargetNode.startIndex,
      endOffset: fnTargetNode.endIndex,
    };

    if (fnName) {
      const existing = this.functions.get(fnName);
      if (existing) {
        if (existing.hasDefinition) {
          this.emit(CErrorCode.DUPLICATE_DECLARATION, CErrorCode.DUPLICATE_DECLARATION.message(fnName), fnNode);
        } else {
          this.checkPrototypeVsSignature(fnName, sig, fnNode);
          existing.hasDefinition = true;
          existing.isStatic = Boolean(existing.isStatic || isStatic);
          existing.isInline = Boolean(existing.isInline || isInline);
          existing.line = sig.line;
          existing.col = sig.col;
          existing.endLine = sig.endLine;
          existing.endCol = sig.endCol;
          existing.startOffset = sig.startOffset;
          existing.endOffset = sig.endOffset;
        }
      } else {
        this.functions.set(fnName, sig);
      }
    }

    const body =
      fnNode.childForFieldName("body") ?? fnNode.namedChildren.find((c) => c.type === "CompoundStatement") ?? null;
    if (!body) return;

    const prevFn = this.currentFunctionName;
    const prevRet = this.currentReturnType;
    const prevUndecl = this.reportedUndeclaredInFn;
    this.currentFunctionName = fnName || "<anonymous>";
    this.currentReturnType = retType;
    this.reportedUndeclaredInFn = new Set();

    this.pushScope();
    for (const p of params) {
      if (p.name) {
        this.declareVar({
          name: p.name,
          type: p.type,
          initialized: true,
          isNullPtr: false,
          constValue: null,
          readCount: 0,
          isParam: true,
          isLocal: true,
          isStatic: false,
          line: p.line,
          col: p.col,
          endLine: p.endLine,
          endCol: p.endCol,
          startOffset: p.startOffset,
          endOffset: p.endOffset,
        });
      }
    }

    const fnDeps = new Map<string, Set<string>>();
    this.visitCompoundStatement(body, fnDeps, false);
    this.checkAlgebraicCycles(fnDeps);

    // M8409: Missing return value in non-void function (C99 allows falling off main)
    const isVoidRet = retType.base === "void" && retType.pointerDepth === 0;
    if (!isVoidRet && fnName !== "main" && !this.blockAlwaysReturns(body)) {
      this.emit(
        CErrorCode.MISSING_RETURN_VALUE,
        CErrorCode.MISSING_RETURN_VALUE.message(fnName, formatTypeForDisplay(retType)),
        fnNode,
      );
    }

    this.popScope();
    this.currentFunctionName = prevFn;
    this.currentReturnType = prevRet;
    this.reportedUndeclaredInFn = prevUndecl;
  }

  private visitDeclaration(declNode: SyntaxNode, isLocal: boolean): void {
    const storageNode =
      declNode.childForFieldName("storage") ??
      declNode.namedChildren.find((c) => c.type === "StorageClassSpecifier") ??
      null;
    const storageText = storageNode?.text.trim() ?? "";
    const isTypedef = storageText === "typedef";
    const isStatic = storageText === "static";
    const isExtern = storageText === "extern";
    const isInline = declNode.namedChildren.some((c) => c.type === "FunctionSpecifier" && c.text.trim() === "inline");

    const quals = declNode.namedChildren.filter((c) => c.type === "TypeQualifier");
    const typeSpec =
      declNode.childForFieldName("type") ?? declNode.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
    const initList =
      declNode.childForFieldName("declarators") ??
      declNode.namedChildren.find((c) => c.type === "InitDeclaratorList") ??
      null;

    // Still resolve TypeSpecifier even if there are no declarators (e.g. `struct S { int a; };` or `enum E { A, B };`)
    const baseType = this.resolveTypeSpecifier(typeSpec);
    if (!initList) return;

    for (const initDecl of initList.namedChildren) {
      if (initDecl.type !== "InitDeclarator") continue;
      const declarator = initDecl.childForFieldName("declarator") ?? initDecl.namedChildren[0] ?? null;
      const initExpr = initDecl.childForFieldName("initializer") ?? null;
      const declInfo = extractDeclaratorInfo(declarator);
      if (!declInfo.name) continue;

      const varType = this.parseTypeFromParts(typeSpec, quals, declarator, baseType);

      if (isTypedef) {
        if (
          (baseType.base === "struct" || baseType.base === "union" || baseType.base === "enum") &&
          baseType.name.includes("(anonymous#")
        ) {
          const oldName = baseType.name;
          const newName = `${baseType.base} ${declInfo.name}`;
          if (baseType.base === "enum") {
            const members = this.enumDefs.get(oldName);
            if (members) {
              this.enumDefs.delete(oldName);
              this.enumDefs.set(newName, members);
            }
          } else {
            const fields = this.structs.get(oldName);
            if (fields) {
              this.structs.delete(oldName);
              this.structs.set(newName, fields);
            }
          }
          baseType.name = newName;
          varType.name = newName;
        }
        varType.displayName = declInfo.name;
        this.typedefs.set(declInfo.name, varType);
        continue;
      }

      // Function prototype inside Declaration
      if (declInfo.isFunction) {
        const { params, isVariadic } = this.extractParameters(declInfo.paramsNode);
        const sig: FuncSig = {
          name: declInfo.name,
          returnType: varType,
          params: params.map((p) => p.type),
          isVariadic,
          hasDefinition: false,
          hasPrototype: true,
          isStatic,
          isInline,
          referenced: false,
          line: initDecl.startPosition.row + 1,
          col: initDecl.startPosition.column + 1,
        };
        const existing = this.functions.get(declInfo.name);
        if (existing) {
          this.checkPrototypeVsSignature(declInfo.name, sig, initDecl);
        } else {
          this.functions.set(declInfo.name, sig);
        }
        continue;
      }

      // Handle unsized array with initializer `int a[] = {1, 2, 3};`
      if (varType.isArray && varType.arrayBound === undefined && initExpr?.type === "InitializerList") {
        let count = 0;
        for (const ch of initExpr.namedChildren) {
          if (ch.type !== "DesignatedInitializer") {
            count++;
          } else {
            count++;
          }
        }
        if (count > 0) varType.arrayBound = count;
      }

      if (varType.isArray && varType.arrayBound !== undefined) {
        this.declaredBounds[declInfo.name] = varType.arrayBound;
      }

      // Evaluate initializer BEFORE marking variable initialized (so `int x = x + 1;` catches M8401)
      let initialized = isExtern || isStatic || !isLocal;
      let isNullPtr = false;
      let constValue: number | null = null;
      let allocActive = false;
      let allocAliasOf: VarSymbol | null = null;
      let pointsToLocal: string | null = null;

      if (initExpr) {
        initialized = true;
        if (initExpr.type === "InitializerList") {
          this.visitInitializerList(initExpr, varType);
        } else {
          if (isPointerLikeType(varType) && this.isNullPointerExpr(initExpr)) {
            isNullPtr = true;
          }
          const rhsType = this.analyzeExpression(initExpr, { readMode: true, emitDiags: true });
          this.checkAssignmentTypeCompatibility(varType, rhsType, initExpr, initDecl);
          if (varType.isConst) {
            constValue = this.evalConstExpr(initExpr);
          }
          if (isLocal && !isStatic && !isExtern && isPointerLikeType(varType)) {
            pointsToLocal = this.findReturnedLocalAddress(initExpr);
            const allocInfo = this.inspectHeapAllocExpr(initExpr);
            if (allocInfo.isAlloc) {
              allocActive = true;
            } else {
              const aliasSym = this.extractSimpleVarSymbol(initExpr);
              if (aliasSym && aliasSym.allocActive) {
                allocAliasOf = aliasSym;
              }
            }
          }
        }
      } else {
        // Non-static top-level scalar declarations in PSCAD fragments (e.g. `double a; double b = a + 5.0;`)
        // should still track initialization so M8401 fires when read before write.
        initialized =
          isExtern || isStatic || varType.isArray || baseType.base === "struct" || baseType.base === "union";
      }

      const targetNode = declInfo.nameNode ?? initDecl;
      this.declareVar({
        name: declInfo.name,
        type: varType,
        initialized,
        isNullPtr,
        constValue,
        readCount: 0,
        isParam: false,
        isLocal,
        isStatic,
        ...(allocActive
          ? {
              allocActive: true,
              allocLine: targetNode.startPosition.row + 1,
              allocCol: targetNode.startPosition.column + 1,
            }
          : {}),
        ...(allocAliasOf ? { allocAliasOf } : {}),
        ...(pointsToLocal ? { pointsToLocal } : {}),
        line: targetNode.startPosition.row + 1,
        col: targetNode.startPosition.column + 1,
        endLine: targetNode.endPosition.row + 1,
        endCol: targetNode.endPosition.column + 1,
        startOffset: targetNode.startIndex,
        endOffset: targetNode.endIndex,
      });
    }
  }

  private visitInitializerList(listNode: SyntaxNode, expectedType?: CTypeInfo): void {
    const fieldMap =
      expectedType && (expectedType.base === "struct" || expectedType.base === "union")
        ? this.structs.get(expectedType.name)
        : undefined;
    for (const ch of listNode.namedChildren) {
      if (ch.type === "InitializerList") {
        this.visitInitializerList(ch);
      } else if (ch.type === "DesignatedInitializer") {
        let designatedFieldType: CTypeInfo | undefined;
        // Designator `.field` is a struct field name (NOT a variable lookup), `[idx]` IS an expr
        for (const des of ch.namedChildren) {
          if (des.type === "Designator") {
            const idx = des.childForFieldName("index");
            if (idx) this.analyzeExpression(idx, { readMode: true, emitDiags: true });
            const fld = des.childForFieldName("field");
            if (fld && fieldMap) {
              const fName = fld.text.trim();
              if (fName && !fieldMap.has(fName)) {
                this.emit(
                  CErrorCode.UNKNOWN_STRUCT_MEMBER,
                  CErrorCode.UNKNOWN_STRUCT_MEMBER.message(expectedType!.displayName ?? expectedType!.name, fName),
                  fld,
                );
              } else if (fName) {
                designatedFieldType = fieldMap.get(fName);
              }
            }
          }
        }
        const val = ch.childForFieldName("value");
        if (val?.type === "InitializerList") {
          this.visitInitializerList(val, designatedFieldType);
        } else if (val) {
          const valType = this.analyzeExpression(val, { readMode: true, emitDiags: true });
          if (designatedFieldType) {
            this.checkAssignmentTypeCompatibility(designatedFieldType, valType, val, ch);
          }
        }
      } else {
        this.analyzeExpression(ch, { readMode: true, emitDiags: true });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Statements & Control Flow
  // -------------------------------------------------------------------------

  private visitCompoundStatement(block: SyntaxNode, depGraph: Map<string, Set<string>>, createNewScope = true): void {
    if (createNewScope) this.pushScope();

    let terminated = false;
    let terminatorNode: SyntaxNode | null = null;
    let firstDead: SyntaxNode | null = null;
    let lastDead: SyntaxNode | null = null;

    const flushDeadSegment = (): void => {
      if (firstDead && lastDead) {
        const relatedInformation: CDiagnosticRelatedInformation[] | undefined = terminatorNode
          ? [
              {
                message: "Control flow terminated here.",
                line: terminatorNode.startPosition.row + 1,
                col: terminatorNode.startPosition.column + 1,
                endLine: terminatorNode.endPosition.row + 1,
                endCol: terminatorNode.endPosition.column + 1,
                startOffset: terminatorNode.startIndex,
                endOffset: terminatorNode.endIndex,
              },
            ]
          : undefined;
        this.emit(CErrorCode.UNREACHABLE_CODE, CErrorCode.UNREACHABLE_CODE.message(), firstDead, {
          endNode: lastDead,
          tags: ["unnecessary"],
          ...(relatedInformation ? { relatedInformation } : {}),
        });
      }
      firstDead = null;
      lastDead = null;
    };

    for (const child of block.namedChildren) {
      const inner = child.type === "Statement" ? (child.namedChildren[0] ?? child) : child;

      // Labels and switch cases reopen reachability
      if (inner.type === "CaseClause" || inner.type === "DefaultClause" || inner.type === "LabeledStatement") {
        flushDeadSegment();
        terminated = false;
        terminatorNode = null;
        this.visitStatement(inner, depGraph);
        continue;
      }

      // Skip empty `;` statement for reachability check
      const isEmptyStmt =
        inner.type === "ExpressionStatement" && !inner.childForFieldName("expr") && inner.namedChildren.length === 0;
      if (terminated && !isEmptyStmt) {
        if (!firstDead) {
          firstDead = inner;
        }
        lastDead = inner;
      }

      if (child.type === "Declaration") {
        this.visitDeclaration(child, this.isInFunction());
      } else {
        this.visitStatement(inner, depGraph);
      }

      if (!terminated && this.statementAlwaysTerminates(inner)) {
        terminated = true;
        terminatorNode = inner;
      }
    }

    flushDeadSegment();

    if (createNewScope) this.popScope();
  }

  private statementAlwaysTerminates(node: SyntaxNode): boolean {
    const n = node.type === "Statement" ? (node.namedChildren[0] ?? node) : node;
    if (
      n.type === "ReturnStatement" ||
      n.type === "BreakStatement" ||
      n.type === "ContinueStatement" ||
      n.type === "GotoStatement"
    ) {
      return true;
    }
    if (n.type === "IfStatement") {
      const cons = n.childForFieldName("consequence");
      const alt = n.childForFieldName("alternative");
      return Boolean(cons && alt && this.statementAlwaysTerminates(cons) && this.statementAlwaysTerminates(alt));
    }
    if (n.type === "CompoundStatement") {
      let term = false;
      for (const ch of n.namedChildren) {
        const inner = ch.type === "Statement" ? (ch.namedChildren[0] ?? ch) : ch;
        if (inner.type === "CaseClause" || inner.type === "DefaultClause" || inner.type === "LabeledStatement") {
          term = false;
        } else if (this.statementAlwaysTerminates(inner)) {
          term = true;
        }
      }
      return term;
    }
    return false;
  }

  private blockAlwaysReturns(node: SyntaxNode): boolean {
    const n = node.type === "Statement" ? (node.namedChildren[0] ?? node) : node;
    if (n.type === "ReturnStatement") {
      return Boolean(n.childForFieldName("value"));
    }
    if (n.type === "IfStatement") {
      const cons = n.childForFieldName("consequence");
      const alt = n.childForFieldName("alternative");
      return Boolean(cons && alt && this.blockAlwaysReturns(cons) && this.blockAlwaysReturns(alt));
    }
    if (n.type === "CompoundStatement") {
      for (const ch of n.namedChildren) {
        if (this.blockAlwaysReturns(ch)) return true;
      }
      return false;
    }
    if (n.type === "SwitchStatement") {
      const body = n.childForFieldName("body");
      if (!body) return false;
      const compound =
        body.type === "CompoundStatement"
          ? body
          : (body.namedChildren.find((c) => c.type === "CompoundStatement") ?? null);
      if (!compound) return false;
      const arms = this.collectSwitchArms(compound);
      if (!arms.some((a) => a.isDefault)) return false;
      for (const arm of arms) {
        if (arm.stmts.length === 0) continue; // shared case label
        const lastReturns = arm.stmts.some((s) => this.blockAlwaysReturns(s));
        const hasBreak = arm.stmts.some((s) => this.containsBreakAtTop(s));
        if (!lastReturns || hasBreak) return false;
      }
      return arms.length > 0;
    }
    return false;
  }

  private containsBreakAtTop(node: SyntaxNode): boolean {
    const n = node.type === "Statement" ? (node.namedChildren[0] ?? node) : node;
    if (n.type === "BreakStatement") return true;
    if (n.type === "IfStatement") {
      const cons = n.childForFieldName("consequence");
      const alt = n.childForFieldName("alternative");
      return Boolean((cons && this.containsBreakAtTop(cons)) || (alt && this.containsBreakAtTop(alt)));
    }
    if (n.type === "CompoundStatement") {
      return n.namedChildren.some((c) => this.containsBreakAtTop(c));
    }
    return false;
  }

  private snapshotInitState(): Map<VarSymbol, boolean> {
    const snap = new Map<VarSymbol, boolean>();
    for (const sc of this.scopes) {
      for (const sym of sc.values()) {
        snap.set(sym, sym.initialized);
      }
    }
    return snap;
  }

  private restoreInitState(snap: Map<VarSymbol, boolean>): void {
    for (const [sym, val] of snap.entries()) {
      sym.initialized = val;
    }
  }

  private snapshotAllocState(): Map<VarSymbol, boolean> {
    const snap = new Map<VarSymbol, boolean>();
    for (const sc of this.scopes) {
      for (const sym of sc.values()) {
        if (sym.isLocal && !sym.isParam) {
          snap.set(sym, Boolean(sym.allocActive));
        }
      }
    }
    return snap;
  }

  private restoreAllocState(snap: Map<VarSymbol, boolean>): void {
    for (const [sym, val] of snap.entries()) {
      sym.allocActive = val;
    }
  }

  private unwrapThroughCasts(node: SyntaxNode | null): SyntaxNode | null {
    let cur = unwrapParensAndExpr(node);
    while (cur && cur.type === "CastExpression") {
      cur = unwrapParensAndExpr(cur.childForFieldName("value"));
    }
    return cur;
  }

  private extractSimpleVarSymbol(node: SyntaxNode | null): VarSymbol | undefined {
    const n = this.unwrapThroughCasts(node);
    if (n?.type === "PrimaryExpression") {
      const id = n.childForFieldName("name")?.text.trim();
      if (id) return this.lookupVar(id);
    }
    return undefined;
  }

  private markSymFreedOrEscaped(sym: VarSymbol | undefined): void {
    const visited = new Set<VarSymbol>();
    let cur: VarSymbol | null | undefined = sym;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      cur.allocActive = false;
      cur = cur.allocAliasOf;
    }
  }

  private inspectHeapAllocExpr(node: SyntaxNode | null): {
    isAlloc: boolean;
    isRealloc: boolean;
    reallocArgSym?: VarSymbol | undefined;
  } {
    const n = this.unwrapThroughCasts(node);
    if (!n || n.type !== "CallExpression") return { isAlloc: false, isRealloc: false };
    const callee = unwrapParensAndExpr(n.childForFieldName("callee"));
    const fnName = callee?.type === "PrimaryExpression" ? (callee.childForFieldName("name")?.text.trim() ?? "") : "";
    if (fnName === "malloc" || fnName === "calloc") {
      return { isAlloc: true, isRealloc: false };
    }
    if (fnName === "realloc") {
      const argsNode =
        n.childForFieldName("arguments") ?? n.namedChildren.find((c) => c.type === "ArgumentList") ?? null;
      const firstArg = argsNode?.namedChildren[0] ?? null;
      return { isAlloc: true, isRealloc: true, reallocArgSym: this.extractSimpleVarSymbol(firstArg) };
    }
    return { isAlloc: false, isRealloc: false };
  }

  private inspectNullGuardCondition(cond: SyntaxNode | null): { sym: VarSymbol; isNullInThen: boolean } | null {
    const n = unwrapParensAndExpr(cond);
    if (!n) return null;
    if (n.type === "PrimaryExpression") {
      const id = n.childForFieldName("name")?.text.trim();
      if (id) {
        const sym = this.lookupVar(id);
        if (sym && isPointerLikeType(sym.type)) return { sym, isNullInThen: false };
      }
      return null;
    }
    if (n.type === "UnaryExpression" && getUnaryOperator(n) === "!") {
      const sym = this.extractSimpleVarSymbol(n.childForFieldName("operand"));
      if (sym && isPointerLikeType(sym.type)) return { sym, isNullInThen: true };
      return null;
    }
    if (n.type === "BinaryExpression") {
      const op = getBinaryOperator(n);
      if (op !== "==" && op !== "!=") return null;
      const left = n.childForFieldName("left");
      const right = n.childForFieldName("right");
      const lSym = this.extractSimpleVarSymbol(left);
      const rSym = this.extractSimpleVarSymbol(right);
      if (lSym && isPointerLikeType(lSym.type) && this.isNullPointerExpr(right)) {
        return { sym: lSym, isNullInThen: op === "==" };
      }
      if (rSym && isPointerLikeType(rSym.type) && this.isNullPointerExpr(left)) {
        return { sym: rSym, isNullInThen: op === "==" };
      }
    }
    return null;
  }

  private visitStatement(node: SyntaxNode, depGraph: Map<string, Set<string>>): void {
    const n = node.type === "Statement" ? (node.namedChildren[0] ?? node) : node;

    switch (n.type) {
      case "CompoundStatement":
        this.visitCompoundStatement(n, depGraph, true);
        break;

      case "ExpressionStatement": {
        const expr = n.childForFieldName("expr") ?? n.namedChildren[0] ?? null;
        if (expr) {
          this.analyzeExpression(expr, { readMode: true, emitDiags: true, depGraph });
        }
        break;
      }

      case "IfStatement": {
        const cond = n.childForFieldName("condition");
        const cons = n.childForFieldName("consequence");
        const alt = n.childForFieldName("alternative");

        this.checkAssignmentInCondition(cond);
        if (cond) this.analyzeExpression(cond, { readMode: true, emitDiags: true });

        const preSnap = this.snapshotInitState();
        const preAlloc = this.snapshotAllocState();
        const guard = this.inspectNullGuardCondition(cond);

        if (guard && guard.isNullInThen) {
          this.markSymFreedOrEscaped(guard.sym);
        }
        if (cons) this.visitStatement(cons, new Map());
        const thenSnap = this.snapshotInitState();
        const thenAlloc = this.snapshotAllocState();
        const thenTerminates = cons ? this.statementAlwaysTerminates(cons) : false;

        if (alt) {
          this.restoreInitState(preSnap);
          this.restoreAllocState(preAlloc);
          if (guard && !guard.isNullInThen) {
            this.markSymFreedOrEscaped(guard.sym);
          }
          this.visitStatement(alt, new Map());
          const elseSnap = this.snapshotInitState();
          const elseAlloc = this.snapshotAllocState();
          const elseTerminates = this.statementAlwaysTerminates(alt);

          for (const [sym, wasInit] of preSnap.entries()) {
            if (wasInit) {
              sym.initialized = true;
            } else if (!thenTerminates && !elseTerminates) {
              sym.initialized = Boolean(thenSnap.get(sym) && elseSnap.get(sym));
            } else if (thenTerminates && !elseTerminates) {
              sym.initialized = Boolean(elseSnap.get(sym));
            } else if (!thenTerminates && elseTerminates) {
              sym.initialized = Boolean(thenSnap.get(sym));
            }
          }

          for (const [sym] of preAlloc.entries()) {
            const thenStill = !thenTerminates && Boolean(thenAlloc.get(sym));
            const elseStill = !elseTerminates && Boolean(elseAlloc.get(sym));
            sym.allocActive = thenStill || elseStill;
          }
        } else {
          // Without else: only preserve initialization if the `if` was unconditionally initialized before
          this.restoreInitState(preSnap);
          for (const [sym, wasAlloc] of preAlloc.entries()) {
            const thenStill = !thenTerminates && Boolean(thenAlloc.get(sym));
            const elseStill = guard && !guard.isNullInThen ? false : wasAlloc;
            sym.allocActive = thenStill || elseStill;
          }
        }
        break;
      }

      case "WhileStatement": {
        const cond = n.childForFieldName("condition");
        const body = n.childForFieldName("body");
        this.checkAssignmentInCondition(cond);
        if (cond) this.analyzeExpression(cond, { readMode: true, emitDiags: true });
        const preSnap = this.snapshotInitState();
        if (body) this.visitStatement(body, new Map());
        this.restoreInitState(preSnap);
        break;
      }

      case "DoWhileStatement": {
        const body = n.childForFieldName("body");
        const cond = n.childForFieldName("condition");
        if (body) this.visitStatement(body, new Map());
        this.checkAssignmentInCondition(cond);
        if (cond) this.analyzeExpression(cond, { readMode: true, emitDiags: true });
        break;
      }

      case "ForStatement": {
        this.pushScope();
        const init = n.childForFieldName("init");
        const cond = n.childForFieldName("condition");
        const step = n.childForFieldName("step");
        const body = n.childForFieldName("body");

        if (init) {
          if (init.type === "Declaration") this.visitDeclaration(init, this.isInFunction());
          else this.visitStatement(init, new Map());
        }
        if (cond) {
          this.checkAssignmentInCondition(cond);
          this.analyzeExpression(cond, { readMode: true, emitDiags: true });
        }
        const preSnap = this.snapshotInitState();
        if (body) this.visitStatement(body, new Map());
        if (step) this.analyzeExpression(step, { readMode: true, emitDiags: true });
        this.restoreInitState(preSnap);
        this.popScope();
        break;
      }

      case "SwitchStatement": {
        const cond = n.childForFieldName("condition");
        const body = n.childForFieldName("body");
        const condType = cond ? this.analyzeExpression(cond, { readMode: true, emitDiags: true }) : makeUnknownType();
        if (body) {
          const compound =
            body.type === "CompoundStatement"
              ? body
              : (body.namedChildren.find((c) => c.type === "CompoundStatement") ?? null);
          if (compound) {
            this.visitSwitchBody(compound, condType, n);
          } else {
            this.visitStatement(body, new Map());
          }
        }
        break;
      }

      case "CaseClause": {
        const val = n.childForFieldName("value");
        if (val) this.analyzeExpression(val, { readMode: true, emitDiags: true });
        break;
      }

      case "ReturnStatement": {
        const val = n.childForFieldName("value");
        if (val) {
          const valType = this.analyzeExpression(val, { readMode: true, emitDiags: true });
          const retSym = this.extractSimpleVarSymbol(val);
          if (retSym) {
            this.markSymFreedOrEscaped(retSym);
          }
          // M8430: Returning address of local stack variable or local array
          const localAddrName = this.findReturnedLocalAddress(val);
          if (localAddrName) {
            this.emit(CErrorCode.RETURN_LOCAL_ADDRESS, CErrorCode.RETURN_LOCAL_ADDRESS.message(localAddrName), val);
          }
          if (this.currentReturnType) {
            if (this.currentReturnType.base === "void" && this.currentReturnType.pointerDepth === 0) {
              this.emit(
                CErrorCode.INCOMPATIBLE_RETURN_TYPE,
                CErrorCode.INCOMPATIBLE_RETURN_TYPE.message(
                  this.currentFunctionName ?? "",
                  "void",
                  formatTypeForDisplay(valType),
                ),
                n,
              );
            } else {
              this.checkReturnTypeCompatibility(this.currentReturnType, valType, val, n);
            }
          }
        } else if (
          this.currentReturnType &&
          !(this.currentReturnType.base === "void" && this.currentReturnType.pointerDepth === 0)
        ) {
          this.emit(
            CErrorCode.INCOMPATIBLE_RETURN_TYPE,
            CErrorCode.INCOMPATIBLE_RETURN_TYPE.message(
              this.currentFunctionName ?? "",
              formatTypeForDisplay(this.currentReturnType),
              "void",
            ),
            n,
          );
        }

        // M8425: Any local heap allocation still live on this return path leaks
        for (let i = 1; i < this.scopes.length; i++) {
          for (const sym of this.scopes[i]!.values()) {
            if (sym.isLocal && !sym.isParam && sym.allocActive) {
              this.emit(
                CErrorCode.MEMORY_LEAK,
                CErrorCode.MEMORY_LEAK.message(sym.name),
                null,
                sym.allocLine ?? sym.line,
                sym.allocCol ?? sym.col,
              );
              sym.allocActive = false;
            }
          }
        }
        break;
      }

      case "DefaultClause":
      case "LabeledStatement":
      case "GotoStatement":
      case "BreakStatement":
      case "ContinueStatement":
        break;

      default:
        break;
    }
  }

  private findReturnedLocalAddress(node: SyntaxNode | null): string | null {
    const n = this.unwrapThroughCasts(node);
    if (!n) return null;

    if (n.type === "UnaryExpression" && getUnaryOperator(n) === "&") {
      let inner = unwrapParensAndExpr(n.childForFieldName("operand"));
      while (inner && inner.type === "MemberExpression") {
        inner = unwrapParensAndExpr(inner.childForFieldName("target"));
      }
      if (inner?.type === "SubscriptExpression") {
        const arr = unwrapParensAndExpr(inner.childForFieldName("array"));
        if (arr?.type === "PrimaryExpression") {
          const arrName = arr.childForFieldName("name")?.text.trim();
          const sym = arrName ? this.lookupVar(arrName) : undefined;
          if (sym && sym.isLocal && !sym.isStatic && !sym.isParam && sym.type.isArray) {
            return sym.name;
          }
        }
        return null;
      }
      if (inner?.type === "PrimaryExpression") {
        const id = inner.childForFieldName("name")?.text.trim();
        const sym = id ? this.lookupVar(id) : undefined;
        if (sym && sym.isLocal && !sym.isStatic) {
          return sym.name;
        }
      }
      return null;
    }

    if (n.type === "PrimaryExpression") {
      const id = n.childForFieldName("name")?.text.trim();
      const sym = id ? this.lookupVar(id) : undefined;
      if (sym && sym.isLocal && !sym.isStatic && !sym.isParam && sym.type.isArray) {
        return sym.name;
      }
      if (sym && sym.pointsToLocal) {
        return sym.pointsToLocal;
      }
      return null;
    }

    if (n.type === "BinaryExpression") {
      const op = getBinaryOperator(n);
      if (op === "+" || op === "-") {
        return (
          this.findReturnedLocalAddress(n.childForFieldName("left")) ??
          this.findReturnedLocalAddress(n.childForFieldName("right"))
        );
      }
    }

    if (n.type === "ConditionalExpression") {
      return (
        this.findReturnedLocalAddress(n.childForFieldName("consequence")) ??
        this.findReturnedLocalAddress(n.childForFieldName("alternative"))
      );
    }

    return null;
  }

  private collectSwitchArms(compound: SyntaxNode): {
    labelNode: SyntaxNode;
    isDefault: boolean;
    stmts: SyntaxNode[];
  }[] {
    const arms: { labelNode: SyntaxNode; isDefault: boolean; stmts: SyntaxNode[] }[] = [];
    let cur: { labelNode: SyntaxNode; isDefault: boolean; stmts: SyntaxNode[] } | null = null;
    for (const ch of compound.namedChildren) {
      const inner = ch.type === "Statement" ? (ch.namedChildren[0] ?? ch) : ch;
      if (inner.type === "CaseClause" || inner.type === "DefaultClause") {
        cur = { labelNode: inner, isDefault: inner.type === "DefaultClause", stmts: [] };
        arms.push(cur);
      } else if (cur) {
        cur.stmts.push(ch);
      }
    }
    return arms;
  }

  private visitSwitchBody(compound: SyntaxNode, condType?: CTypeInfo, switchNode?: SyntaxNode): void {
    this.pushScope();
    // Visit declarations/statements inside switch compound normally for scoping & expression checks
    for (const ch of compound.namedChildren) {
      if (ch.type === "Declaration") {
        this.visitDeclaration(ch, this.isInFunction());
      } else {
        this.visitStatement(ch, new Map());
      }
    }

    const arms = this.collectSwitchArms(compound);

    // M8431: Duplicate case value or multiple default labels in switch
    const seenCases = new Set<number>();
    let seenDefault = false;
    for (const arm of arms) {
      if (arm.isDefault) {
        if (seenDefault) {
          this.emit(CErrorCode.DUPLICATE_CASE_VALUE, CErrorCode.DUPLICATE_CASE_VALUE.message("default"), arm.labelNode);
        } else {
          seenDefault = true;
        }
      } else {
        const valNode = arm.labelNode.childForFieldName("value");
        const cval = this.evalConstExpr(valNode);
        if (cval !== null) {
          if (seenCases.has(cval)) {
            this.emit(
              CErrorCode.DUPLICATE_CASE_VALUE,
              CErrorCode.DUPLICATE_CASE_VALUE.message(String(cval)),
              arm.labelNode,
            );
          } else {
            seenCases.add(cval);
          }
        }
      }
    }

    // M8423: Incomplete enum switch (missing enumerators with no default clause)
    if (
      condType &&
      condType.base === "enum" &&
      condType.pointerDepth === 0 &&
      !condType.isArray &&
      !arms.some((a) => a.isDefault)
    ) {
      const members = this.enumDefs.get(condType.name);
      if (members && members.size > 0) {
        const coveredNames = new Set<string>();
        const coveredVals = new Set<number>();
        for (const arm of arms) {
          if (arm.isDefault) continue;
          const valNode = arm.labelNode.childForFieldName("value");
          const unwrapped = unwrapParensAndExpr(valNode);
          if (unwrapped?.type === "PrimaryExpression") {
            const cname = unwrapped.childForFieldName("name")?.text.trim();
            if (cname) coveredNames.add(cname);
          }
          const cval = this.evalConstExpr(valNode);
          if (cval !== null) coveredVals.add(cval);
        }
        const missing: string[] = [];
        const condIv = this.getFormalInterval(switchNode?.childForFieldName("condition") ?? null);
        for (const m of members) {
          if (coveredNames.has(m)) continue;
          const mVal = this.enumConstants.get(m);
          if (mVal !== undefined && coveredVals.has(mVal)) continue;
          if (
            condIv &&
            mVal !== undefined &&
            Number.isFinite(condIv.min) &&
            Number.isFinite(condIv.max) &&
            (mVal < condIv.min || mVal > condIv.max)
          ) {
            continue;
          }
          missing.push(m);
        }
        if (missing.length > 0) {
          const enumLabel = condType.displayName ?? condType.name;
          const formatted = missing.map((m) => `'${m}'`).join(", ");
          this.emit(
            CErrorCode.INCOMPLETE_ENUM_SWITCH,
            CErrorCode.INCOMPLETE_ENUM_SWITCH.message(enumLabel, formatted),
            switchNode ?? compound,
          );
        }
      }
    }

    // M8416: Implicit fallthrough detection
    for (let i = 0; i + 1 < arms.length; i++) {
      const arm = arms[i]!;
      if (arm.stmts.length === 0) continue; // intentional stacked labels `case 1: case 2:`
      const terminates = arm.stmts.some((s) => this.statementAlwaysTerminates(s));
      if (!terminates) {
        const lastStmt = arm.stmts[arm.stmts.length - 1]!;
        const nextArm = arms[i + 1]!;
        const gap = this.source.slice(lastStmt.endOffset, nextArm.labelNode.startOffset).toLowerCase();
        if (!gap.includes("fallthrough") && !gap.includes("fall through")) {
          this.emit(CErrorCode.IMPLICIT_FALLTHROUGH, CErrorCode.IMPLICIT_FALLTHROUGH.message(), nextArm.labelNode);
        }
      }
    }
    this.popScope();
  }

  private checkAssignmentInCondition(cond: SyntaxNode | null): void {
    const inner = unwrapExpr(cond);
    if (inner && inner.type === "AssignmentExpression") {
      this.emit(CErrorCode.ASSIGNMENT_IN_CONDITIONAL, CErrorCode.ASSIGNMENT_IN_CONDITIONAL.message(), inner);
    }
  }

  // -------------------------------------------------------------------------
  // Expressions & Semantic Rules
  // -------------------------------------------------------------------------

  private analyzeExpression(
    node: SyntaxNode | null,
    ctx: { readMode: boolean; emitDiags: boolean; depGraph?: Map<string, Set<string>> },
  ): CTypeInfo {
    if (!node) return makeUnknownType();

    if (node.type === "Expression") {
      return this.analyzeExpression(node.namedChildren[0] ?? null, ctx);
    }

    if (node.type === "PrimaryExpression") {
      const nameNode = node.childForFieldName("name");
      if (nameNode) {
        const id = nameNode.text.trim();
        const sym = this.lookupVar(id);
        if (sym) {
          if (ctx.readMode) {
            sym.readCount++;
            if (
              ctx.emitDiags &&
              !sym.initialized &&
              !sym.type.isArray &&
              sym.type.base !== "struct" &&
              sym.type.base !== "union"
            ) {
              this.emit(CErrorCode.UNINITIALIZED_VARIABLE, CErrorCode.UNINITIALIZED_VARIABLE.message(id), nameNode);
            }
          }
          return sym.type;
        }
        if (this.enums.has(id)) {
          return makeIntType(false, 32, "int");
        }
        const fnSig = this.functions.get(id);
        if (fnSig) {
          if (this.currentFunctionName !== id) {
            fnSig.referenced = true;
          }
          return {
            base: "fnptr",
            name: `${formatTypeForDisplay(fnSig.returnType)} (*)()`,
            isUnsigned: false,
            isSigned: false,
            bits: 64,
            pointerDepth: 1,
            isArray: false,
            isConst: false,
            pointeeConst: false,
            isFunctionPointer: true,
          };
        }
        const macroRes = this.evalMacroNumeric(id);
        if (macroRes.valid) {
          if (macroRes.isFloat) return makeFloatType(64);
          return makeIntType(macroRes.isUnsigned, macroRes.isLong ? 64 : 32);
        }
        if (id === "__func__") {
          return {
            base: "char",
            name: "char",
            isUnsigned: false,
            isSigned: false,
            bits: 8,
            pointerDepth: 1,
            isArray: true,
            isConst: true,
            pointeeConst: true,
          };
        }
        const rawMacro = this.macroValues.get(id);
        if (rawMacro && rawMacro.length >= 2 && rawMacro.charCodeAt(0) === 34) {
          return {
            base: "char",
            name: "char",
            isUnsigned: false,
            isSigned: false,
            bits: 8,
            pointerDepth: 1,
            isArray: false,
            isConst: false,
            pointeeConst: false,
          };
        }
        if (
          ctx.emitDiags &&
          this.isInFunction() &&
          !this.functions.has(id) &&
          !this.enums.has(id) &&
          !this.typedefs.has(id) &&
          !this.macros.has(id) &&
          !STANDARD_LIBRARY_IDENTIFIERS.has(id)
        ) {
          if (!this.reportedUndeclaredInFn.has(id)) {
            this.reportedUndeclaredInFn.add(id);
            this.emit(CErrorCode.UNDECLARED_IDENTIFIER, CErrorCode.UNDECLARED_IDENTIFIER.message(id), nameNode);
          }
        }
        return makeUnknownType();
      }

      const numNode = node.childForFieldName("number");
      if (numNode) {
        const parsed = parseNumberLiteral(numNode.text);
        if (parsed.isFloat) {
          const isF = numNode.text.endsWith("f") || numNode.text.endsWith("F");
          return makeFloatType(isF ? 32 : 64);
        }
        return makeIntType(parsed.isUnsigned, parsed.isLong ? 64 : 32);
      }

      const strNode = node.childForFieldName("string");
      if (strNode) {
        return {
          base: "char",
          name: "char",
          isUnsigned: false,
          isSigned: false,
          bits: 8,
          pointerDepth: 1,
          isArray: false,
          isConst: false,
          pointeeConst: false,
        };
      }

      const charNode = node.childForFieldName("char");
      if (charNode) {
        return makeIntType(false, 32, "int");
      }

      const innerExpr = node.childForFieldName("expression");
      if (innerExpr) {
        return this.analyzeExpression(innerExpr, ctx);
      }
      return makeUnknownType();
    }

    if (node.type === "PostfixExpression") {
      return this.analyzeExpression(node.namedChildren[0] ?? null, ctx);
    }

    if (node.type === "AssignmentExpression") {
      const lhs = node.childForFieldName("left");
      const rhs = node.childForFieldName("right");
      const opNode = node.childForFieldName("operator");
      const op = opNode?.text.trim() ?? "=";

      // Evaluate RHS first so `x = x + 1` detects uninitialized x
      const rhsType = this.analyzeExpression(rhs, { readMode: true, emitDiags: ctx.emitDiags });

      // Constant div/mod by zero on `/=` or `%=`
      if (ctx.emitDiags && (op === "/=" || op === "%=")) {
        const rVal = this.evalConstExpr(rhs);
        if (rVal !== null && rVal === 0) {
          this.emit(CErrorCode.CONSTANT_DIVISION_BY_ZERO, CErrorCode.CONSTANT_DIVISION_BY_ZERO.message(), rhs ?? node);
        }
      }

      // Check LHS
      const lhsInner = unwrapParensAndExpr(lhs);
      const isCompound = op !== "=";
      const lhsType = this.analyzeLValue(lhsInner, { isCompound, emitDiags: ctx.emitDiags });

      if (ctx.emitDiags && lhsInner) {
        this.checkAssignmentTypeCompatibility(lhsType, rhsType, rhs, node);
      }

      // Update initialization / nullness / allocation tracking / algebraic cycle graph
      if (lhsInner?.type === "PrimaryExpression") {
        const idNode = lhsInner.childForFieldName("name");
        if (idNode) {
          const varName = idNode.text.trim();
          const sym = this.lookupVar(varName);
          if (sym) {
            sym.initialized = true;
            if (isPointerLikeType(sym.type)) {
              sym.isNullPtr = this.isNullPointerExpr(rhs);
              if (op === "=") {
                sym.pointsToLocal = sym.isLocal && !sym.isStatic && rhs ? this.findReturnedLocalAddress(rhs) : null;
              }
            }
            if (op === "=") {
              const allocInfo = rhs ? this.inspectHeapAllocExpr(rhs) : { isAlloc: false, isRealloc: false };
              const rhsSym = rhs ? this.extractSimpleVarSymbol(rhs) : undefined;
              if (sym.isLocal && !sym.isParam && !sym.isStatic && isPointerLikeType(sym.type)) {
                if (allocInfo.isAlloc) {
                  if (allocInfo.isRealloc && allocInfo.reallocArgSym) {
                    if (allocInfo.reallocArgSym !== sym) {
                      this.markSymFreedOrEscaped(allocInfo.reallocArgSym);
                      if (sym.allocActive && ctx.emitDiags) {
                        this.emit(
                          CErrorCode.MEMORY_LEAK,
                          CErrorCode.MEMORY_LEAK.message(sym.name),
                          null,
                          sym.allocLine ?? sym.line,
                          sym.allocCol ?? sym.col,
                        );
                      }
                    }
                  } else if (sym.allocActive && ctx.emitDiags) {
                    this.emit(
                      CErrorCode.MEMORY_LEAK,
                      CErrorCode.MEMORY_LEAK.message(sym.name),
                      null,
                      sym.allocLine ?? sym.line,
                      sym.allocCol ?? sym.col,
                    );
                  }
                  sym.allocActive = true;
                  sym.allocAliasOf = null;
                  sym.allocLine = idNode.startPosition.row + 1;
                  sym.allocCol = idNode.startPosition.column + 1;
                } else if (rhsSym && rhsSym !== sym) {
                  if (sym.allocActive && ctx.emitDiags) {
                    this.emit(
                      CErrorCode.MEMORY_LEAK,
                      CErrorCode.MEMORY_LEAK.message(sym.name),
                      null,
                      sym.allocLine ?? sym.line,
                      sym.allocCol ?? sym.col,
                    );
                    sym.allocActive = false;
                  }
                  if (rhsSym.allocActive || rhsSym.allocAliasOf) {
                    sym.allocAliasOf = rhsSym;
                  }
                } else if (rhsSym !== sym) {
                  if (sym.allocActive && ctx.emitDiags) {
                    this.emit(
                      CErrorCode.MEMORY_LEAK,
                      CErrorCode.MEMORY_LEAK.message(sym.name),
                      null,
                      sym.allocLine ?? sym.line,
                      sym.allocCol ?? sym.col,
                    );
                  }
                  sym.allocActive = false;
                  sym.allocAliasOf = null;
                }
              } else if (rhsSym) {
                // Storing into global, static, or pointer parameter escapes the allocation
                this.markSymFreedOrEscaped(rhsSym);
              }
            }
          }
          if (ctx.depGraph && op === "=" && rhs) {
            const rhsVars = new Set<string>();
            this.collectExprIdentifiers(rhs, rhsVars);
            let edges = ctx.depGraph.get(varName);
            if (!edges) {
              edges = new Set();
              ctx.depGraph.set(varName, edges);
            }
            for (const rv of rhsVars) {
              if (rv !== varName) edges.add(rv);
            }
          }
        }
      } else if (op === "=" && rhs) {
        // Storing into *out, out->field, s.field, or arr[i] escapes the allocation
        const rhsSym = this.extractSimpleVarSymbol(rhs);
        if (rhsSym) {
          this.markSymFreedOrEscaped(rhsSym);
        }
      }

      return lhsType;
    }

    if (node.type === "ConditionalExpression") {
      const cond = node.childForFieldName("condition");
      const cons = node.childForFieldName("consequence");
      const alt = node.childForFieldName("alternative");
      this.analyzeExpression(cond, { readMode: true, emitDiags: ctx.emitDiags });
      const t1 = this.analyzeExpression(cons, { readMode: true, emitDiags: ctx.emitDiags });
      const t2 = this.analyzeExpression(alt, { readMode: true, emitDiags: ctx.emitDiags });
      return this.usualArithmeticResult(t1, t2);
    }

    if (node.type === "BinaryExpression") {
      const op = getBinaryOperator(node);
      const left = node.childForFieldName("left");
      const right = node.childForFieldName("right");

      const lt = this.analyzeExpression(left, { readMode: true, emitDiags: ctx.emitDiags });
      const rt = this.analyzeExpression(right, { readMode: true, emitDiags: ctx.emitDiags });

      if (ctx.emitDiags && (op === "/" || op === "%")) {
        const rVal = this.evalConstExpr(right);
        if (rVal !== null && rVal === 0) {
          this.emit(
            CErrorCode.CONSTANT_DIVISION_BY_ZERO,
            CErrorCode.CONSTANT_DIVISION_BY_ZERO.message(),
            right ?? node,
          );
        }
      }

      if (ctx.emitDiags && (op === "<" || op === "<=" || op === ">" || op === ">=" || op === "==" || op === "!=")) {
        this.checkSignCompare(lt, rt, left, right, node);
      }

      if (
        op === "==" ||
        op === "!=" ||
        op === "<" ||
        op === "<=" ||
        op === ">" ||
        op === ">=" ||
        op === "&&" ||
        op === "||"
      ) {
        return makeIntType(false, 32, "int");
      }
      return this.usualArithmeticResult(lt, rt);
    }

    if (node.type === "CastExpression") {
      const typeNode = node.childForFieldName("type");
      const valNode = node.childForFieldName("value");
      // Explicit cast `(void)x` counts as intentional use without warnings
      const valType = this.analyzeExpression(valNode, { readMode: true, emitDiags: ctx.emitDiags });
      if (typeNode) {
        const quals = typeNode.namedChildren.filter((c) => c.type === "TypeQualifier");
        const ts =
          typeNode.childForFieldName("type") ?? typeNode.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
        const absDecl = typeNode.childForFieldName("declarator") ?? null;
        const castType = this.parseTypeFromParts(ts, quals, absDecl);
        if (ctx.emitDiags && this.isStrictAliasingViolation(castType, valType, valNode)) {
          this.emit(
            CErrorCode.STRICT_ALIASING,
            CErrorCode.STRICT_ALIASING.message(formatTypeForDisplay(valType), formatTypeForDisplay(castType)),
            node,
          );
        }
        return castType;
      }
      return makeUnknownType();
    }

    if (node.type === "CompoundLiteral") {
      const typeNode = node.childForFieldName("type");
      const initNode = node.childForFieldName("initializer");
      if (initNode) this.visitInitializerList(initNode);
      if (typeNode) {
        const quals = typeNode.namedChildren.filter((c) => c.type === "TypeQualifier");
        const ts =
          typeNode.childForFieldName("type") ?? typeNode.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
        const absDecl = typeNode.childForFieldName("declarator") ?? null;
        return this.parseTypeFromParts(ts, quals, absDecl);
      }
      return makeUnknownType();
    }

    if (node.type === "UnaryExpression") {
      const op = getUnaryOperator(node);
      if (op === "sizeof") {
        const exprArg = node.childForFieldName("type");
        const operandIdent = node.childForFieldName("operand");
        if (exprArg && exprArg.type === "Expression") {
          // `sizeof(expr)` does not evaluate `expr` at runtime (no uninit read), but marks variable used
          this.analyzeExpression(exprArg, { readMode: true, emitDiags: false });
          const inner = unwrapParensAndExpr(exprArg);
          if (ctx.emitDiags && inner?.type === "PrimaryExpression") {
            const id = inner.childForFieldName("name")?.text.trim() ?? "";
            if (id) {
              const sym = this.lookupVar(id);
              if (sym && sym.isParam && sym.type.isArray) {
                this.emit(CErrorCode.SIZEOF_ARRAY_PARAMETER, CErrorCode.SIZEOF_ARRAY_PARAMETER.message(id), node);
              }
            }
          }
        } else if (exprArg && exprArg.type === "TypeName") {
          // GLR parser may resolve `sizeof(ident)` as `TypeName -> TypeSpecifier -> TypedefName`
          const hasQual = exprArg.namedChildren.some((c) => c.type === "TypeQualifier");
          const hasAbs = Boolean(exprArg.childForFieldName("declarator"));
          const ts =
            exprArg.childForFieldName("type") ?? exprArg.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
          const innerTs = ts?.type === "TypeSpecifier" ? (ts.namedChildren[0] ?? ts) : ts;
          if (!hasQual && !hasAbs && innerTs?.type === "TypedefName") {
            const id = (innerTs.childForFieldName("name")?.text ?? innerTs.text).trim();
            const sym = id ? this.lookupVar(id) : undefined;
            if (sym) {
              sym.readCount++;
              if (ctx.emitDiags && sym.isParam && sym.type.isArray) {
                this.emit(CErrorCode.SIZEOF_ARRAY_PARAMETER, CErrorCode.SIZEOF_ARRAY_PARAMETER.message(id), node);
              }
            }
          }
        } else if (operandIdent && operandIdent.type === "IDENTIFIER") {
          const id = operandIdent.text.trim();
          const sym = this.lookupVar(id);
          if (sym) {
            sym.readCount++;
            if (ctx.emitDiags && sym.isParam && sym.type.isArray) {
              this.emit(CErrorCode.SIZEOF_ARRAY_PARAMETER, CErrorCode.SIZEOF_ARRAY_PARAMETER.message(id), node);
            }
          }
        }
        return makeIntType(true, 64, "size_t");
      }

      const operand = node.childForFieldName("operand");
      if (!operand) {
        // Wrapper around CastExpression or PostfixExpression
        return this.analyzeExpression(node.namedChildren[0] ?? null, ctx);
      }

      if (op === "&") {
        // Taking address marks variable initialized (e.g. scanf("%d", &x)) and read
        const inner = unwrapParensAndExpr(operand);
        if (inner?.type === "PrimaryExpression") {
          const idNode = inner.childForFieldName("name");
          if (idNode) {
            const sym = this.lookupVar(idNode.text.trim());
            if (sym) {
              sym.readCount++;
              sym.initialized = true;
              return {
                ...sym.type,
                pointerDepth: sym.type.pointerDepth + 1,
                pointeeConst: sym.type.pointerDepth === 0 ? sym.type.isConst : sym.type.pointeeConst,
                isConst: false,
              };
            }
          }
        }
        const innerType = this.analyzeExpression(operand, { readMode: false, emitDiags: ctx.emitDiags });
        return {
          ...innerType,
          pointerDepth: innerType.pointerDepth + 1,
          pointeeConst: innerType.pointerDepth === 0 ? innerType.isConst : innerType.pointeeConst,
          isConst: false,
        };
      }

      if (op === "*") {
        const opType = this.analyzeExpression(operand, { readMode: true, emitDiags: ctx.emitDiags });
        if (ctx.emitDiags && this.isNullPointerExpr(operand)) {
          this.emit(
            CErrorCode.NULL_POINTER_DEREFERENCE,
            CErrorCode.NULL_POINTER_DEREFERENCE.message(operand.text.trim()),
            node,
          );
        }
        if (opType.pointerDepth > 0) {
          return {
            ...opType,
            pointerDepth: opType.pointerDepth - 1,
            isConst: opType.pointeeConst,
            pointeeConst: false,
          };
        }
        return makeUnknownType();
      }

      if (op === "++" || op === "--") {
        const inner = unwrapParensAndExpr(operand);
        return this.analyzeLValue(inner, { isCompound: true, emitDiags: ctx.emitDiags });
      }

      const t = this.analyzeExpression(operand, { readMode: true, emitDiags: ctx.emitDiags });
      if (op === "!") return makeIntType(false, 32, "int");
      return t;
    }

    if (node.type === "PostfixIncrement") {
      const operand = node.childForFieldName("operand");
      const inner = unwrapParensAndExpr(operand);
      return this.analyzeLValue(inner, { isCompound: true, emitDiags: ctx.emitDiags });
    }

    if (node.type === "SubscriptExpression") {
      const arrNode = node.childForFieldName("array");
      const idxNode = node.childForFieldName("index");
      const arrType = this.analyzeExpression(arrNode, { readMode: true, emitDiags: ctx.emitDiags });
      this.analyzeExpression(idxNode, { readMode: true, emitDiags: ctx.emitDiags });

      if (ctx.emitDiags) {
        const arrInner = unwrapParensAndExpr(arrNode);
        if (arrInner?.type === "PrimaryExpression") {
          const arrName = arrInner.childForFieldName("name")?.text.trim() ?? "";
          if (arrName) {
            const sym = this.lookupVar(arrName);
            const bound = sym?.type.arrayBound ?? this.declaredBounds[arrName];
            const idxVal = this.evalConstExpr(idxNode);
            if (bound !== undefined && idxVal !== null && Number.isInteger(idxVal) && (idxVal >= bound || idxVal < 0)) {
              this.emit(
                CErrorCode.ARRAY_BOUNDS_OVERFLOW,
                CErrorCode.ARRAY_BOUNDS_OVERFLOW.message(arrName, idxVal, bound),
                node,
              );
            }
          }
        }
      }

      if (arrType.isArray) {
        return { ...arrType, isArray: false, arrayBound: undefined };
      }
      if (arrType.pointerDepth > 0) {
        return {
          ...arrType,
          pointerDepth: arrType.pointerDepth - 1,
          isConst: arrType.pointeeConst,
          pointeeConst: false,
        };
      }
      return makeUnknownType();
    }

    if (node.type === "MemberExpression" || node.type === "PointerMemberExpression") {
      const target = node.childForFieldName("target");
      const fieldNode = node.childForFieldName("field");
      const targetType = this.analyzeExpression(target, { readMode: true, emitDiags: ctx.emitDiags });

      if (ctx.emitDiags && node.type === "PointerMemberExpression" && this.isNullPointerExpr(target)) {
        this.emit(
          CErrorCode.NULL_POINTER_DEREFERENCE,
          CErrorCode.NULL_POINTER_DEREFERENCE.message(target?.text.trim() ?? "NULL"),
          node,
        );
      }

      const fieldName = fieldNode?.text.trim() ?? "";
      const isArrow = node.type === "PointerMemberExpression";
      if (targetType.base !== "unknown") {
        const isStructOrUnion = targetType.base === "struct" || targetType.base === "union";
        const effectiveDepth = targetType.pointerDepth + (targetType.isArray ? 1 : 0);
        if (
          (isArrow && (!isStructOrUnion || effectiveDepth !== 1)) ||
          (!isArrow && (!isStructOrUnion || effectiveDepth !== 0))
        ) {
          if (ctx.emitDiags && fieldName) {
            this.emit(
              CErrorCode.UNKNOWN_STRUCT_MEMBER,
              CErrorCode.UNKNOWN_STRUCT_MEMBER.message(formatTypeForDisplay(targetType), fieldName),
              fieldNode ?? node,
            );
          }
          return makeUnknownType();
        }
      }

      const fieldMap = this.structs.get(targetType.name);
      if (fieldMap && fieldName) {
        const found = fieldMap.get(fieldName);
        if (found) {
          return { ...found };
        }
        if (ctx.emitDiags) {
          this.emit(
            CErrorCode.UNKNOWN_STRUCT_MEMBER,
            CErrorCode.UNKNOWN_STRUCT_MEMBER.message(targetType.displayName ?? targetType.name, fieldName),
            fieldNode ?? node,
          );
        }
      }
      return makeUnknownType();
    }

    if (node.type === "CallExpression") {
      const calleeNode = node.childForFieldName("callee");
      const argsNode =
        node.childForFieldName("arguments") ?? node.namedChildren.find((c) => c.type === "ArgumentList") ?? null;
      const args = argsNode ? argsNode.namedChildren : [];

      const calleeInner = unwrapParensAndExpr(calleeNode);
      let calleeName = "";
      if (calleeInner?.type === "PrimaryExpression") {
        calleeName = calleeInner.childForFieldName("name")?.text.trim() ?? "";
      }

      // Check callee declaration (mark variable read if function pointer variable)
      if (calleeName) {
        const sym = this.lookupVar(calleeName);
        if (sym) {
          sym.readCount++;
        } else {
          const sig = this.functions.get(calleeName);
          if (sig) {
            if (this.currentFunctionName !== calleeName) {
              sig.referenced = true;
            }
          } else if (
            ctx.emitDiags &&
            this.isInFunction() &&
            !this.macros.has(calleeName) &&
            !STANDARD_LIBRARY_IDENTIFIERS.has(calleeName)
          ) {
            if (!this.reportedUndeclaredInFn.has(calleeName)) {
              this.reportedUndeclaredInFn.add(calleeName);
              this.emit(
                CErrorCode.IMPLICIT_FUNCTION_DECLARATION,
                CErrorCode.IMPLICIT_FUNCTION_DECLARATION.message(calleeName),
                calleeInner ?? node,
              );
            }
          }
        }
      } else {
        this.analyzeExpression(calleeNode, { readMode: true, emitDiags: ctx.emitDiags });
      }

      const argTypes: CTypeInfo[] = [];
      for (const arg of args) {
        argTypes.push(this.analyzeExpression(arg, { readMode: true, emitDiags: ctx.emitDiags }));
      }

      if (calleeName === "free" && args.length >= 1) {
        const freedSym = this.extractSimpleVarSymbol(args[0]!);
        if (freedSym) {
          this.markSymFreedOrEscaped(freedSym);
        }
      }

      if (ctx.emitDiags && calleeName) {
        if (
          calleeName === "strcpy" ||
          calleeName === "memcpy" ||
          calleeName === "memmove" ||
          calleeName === "strncpy" ||
          calleeName === "sprintf"
        ) {
          this.checkUnsafeBufferCopy(calleeName, args, node);
        }
        const sig = this.functions.get(calleeName);
        if (PRINTF_FAMILY.has(calleeName) || SCANF_FAMILY.has(calleeName)) {
          this.checkFormatStringCall(calleeName, args, argTypes, node);
          if (sig) {
            this.checkCallArguments(calleeName, sig, args, argTypes, node);
            return sig.returnType;
          }
        } else if (sig) {
          this.checkCallArguments(calleeName, sig, args, argTypes, node);
          return sig.returnType;
        }
      } else if (calleeName) {
        const sig = this.functions.get(calleeName);
        if (sig) return sig.returnType;
      }

      if (calleeName === "malloc" || calleeName === "calloc" || calleeName === "realloc") {
        return {
          base: "void",
          name: "void",
          isUnsigned: false,
          isSigned: false,
          bits: 32,
          pointerDepth: 1,
          isArray: false,
          isConst: false,
          pointeeConst: false,
        };
      }

      return makeUnknownType();
    }

    return makeUnknownType();
  }

  private analyzeLValue(lhsInner: SyntaxNode | null, ctx: { isCompound: boolean; emitDiags: boolean }): CTypeInfo {
    if (!lhsInner) return makeUnknownType();

    if (lhsInner.type === "PrimaryExpression") {
      const idNode = lhsInner.childForFieldName("name");
      if (idNode) {
        const id = idNode.text.trim();
        const sym = this.lookupVar(id);
        if (sym) {
          if (ctx.isCompound) {
            sym.readCount++;
            if (ctx.emitDiags && !sym.initialized) {
              this.emit(CErrorCode.UNINITIALIZED_VARIABLE, CErrorCode.UNINITIALIZED_VARIABLE.message(id), idNode);
            }
          }
          if (ctx.emitDiags && sym.type.isConst) {
            this.emit(CErrorCode.CONST_QUALIFIER_VIOLATION, CErrorCode.CONST_QUALIFIER_VIOLATION.message(id), lhsInner);
          }
          return sym.type;
        }
        if (ctx.emitDiags && this.isInFunction() && !this.macros.has(id) && !STANDARD_LIBRARY_IDENTIFIERS.has(id)) {
          if (!this.reportedUndeclaredInFn.has(id)) {
            this.reportedUndeclaredInFn.add(id);
            this.emit(CErrorCode.UNDECLARED_IDENTIFIER, CErrorCode.UNDECLARED_IDENTIFIER.message(id), idNode);
          }
        }
        return makeUnknownType();
      }
    }

    if (lhsInner.type === "UnaryExpression" && getUnaryOperator(lhsInner) === "*") {
      const operand = lhsInner.childForFieldName("operand");
      const ptrType = this.analyzeExpression(operand, { readMode: true, emitDiags: ctx.emitDiags });
      if (ctx.emitDiags && this.isNullPointerExpr(operand)) {
        this.emit(
          CErrorCode.NULL_POINTER_DEREFERENCE,
          CErrorCode.NULL_POINTER_DEREFERENCE.message(operand?.text.trim() ?? "NULL"),
          lhsInner,
        );
      }
      if (ctx.emitDiags && ptrType.pointeeConst) {
        this.emit(
          CErrorCode.CONST_QUALIFIER_VIOLATION,
          CErrorCode.CONST_QUALIFIER_VIOLATION.message(lhsInner.text.trim()),
          lhsInner,
        );
      }
      if (ptrType.pointerDepth > 0) {
        return {
          ...ptrType,
          pointerDepth: ptrType.pointerDepth - 1,
          isConst: ptrType.pointeeConst,
          pointeeConst: false,
        };
      }
      return makeUnknownType();
    }

    if (lhsInner.type === "SubscriptExpression") {
      const arrType = this.analyzeExpression(lhsInner, { readMode: true, emitDiags: ctx.emitDiags });
      const arrInner = unwrapParensAndExpr(lhsInner.childForFieldName("array"));
      if (ctx.emitDiags && arrInner?.type === "PrimaryExpression") {
        const arrSym = this.lookupVar(arrInner.childForFieldName("name")?.text.trim() ?? "");
        if (arrSym && (arrSym.type.pointeeConst || (arrSym.type.isArray && arrSym.type.isConst))) {
          this.emit(
            CErrorCode.CONST_QUALIFIER_VIOLATION,
            CErrorCode.CONST_QUALIFIER_VIOLATION.message(lhsInner.text.trim()),
            lhsInner,
          );
        }
      }
      return arrType;
    }

    if (lhsInner.type === "MemberExpression" || lhsInner.type === "PointerMemberExpression") {
      const target = lhsInner.childForFieldName("target");
      const targetInner = unwrapParensAndExpr(target);
      const tType = this.analyzeExpression(lhsInner, { readMode: true, emitDiags: ctx.emitDiags });
      if (ctx.emitDiags) {
        if (lhsInner.type === "MemberExpression" && targetInner?.type === "PrimaryExpression") {
          const sym = this.lookupVar(targetInner.childForFieldName("name")?.text.trim() ?? "");
          if (sym && sym.type.isConst) {
            this.emit(
              CErrorCode.CONST_QUALIFIER_VIOLATION,
              CErrorCode.CONST_QUALIFIER_VIOLATION.message(lhsInner.text.trim()),
              lhsInner,
            );
          }
        } else if (lhsInner.type === "PointerMemberExpression") {
          const ptrT = this.inferExprTypeReadOnly(target);
          if (ptrT.pointeeConst) {
            this.emit(
              CErrorCode.CONST_QUALIFIER_VIOLATION,
              CErrorCode.CONST_QUALIFIER_VIOLATION.message(lhsInner.text.trim()),
              lhsInner,
            );
          }
        }
      }
      return tType;
    }

    return this.analyzeExpression(lhsInner, { readMode: true, emitDiags: ctx.emitDiags });
  }

  private collectExprIdentifiers(node: SyntaxNode | null, out: Set<string>): void {
    if (!node) return;
    if (node.type === "MemberExpression" || node.type === "PointerMemberExpression") {
      this.collectExprIdentifiers(node.childForFieldName("target"), out);
      return;
    }
    if (node.type === "CallExpression") {
      const argsNode =
        node.childForFieldName("arguments") ?? node.namedChildren.find((c) => c.type === "ArgumentList") ?? null;
      if (argsNode) {
        for (const a of argsNode.namedChildren) this.collectExprIdentifiers(a, out);
      }
      return;
    }
    if (node.type === "PrimaryExpression") {
      const nameNode = node.childForFieldName("name");
      if (nameNode) {
        const id = nameNode.text.trim();
        if (id !== "NULL" && id !== "true" && id !== "false") out.add(id);
        return;
      }
    }
    for (const ch of node.namedChildren) {
      this.collectExprIdentifiers(ch, out);
    }
  }

  private usualArithmeticResult(a: CTypeInfo, b: CTypeInfo): CTypeInfo {
    if (a.base === "unknown") return b;
    if (b.base === "unknown") return a;
    if (a.base === "double" || b.base === "double") return makeFloatType(64);
    if (a.base === "float" || b.base === "float") return makeFloatType(32);
    if (isPointerLikeType(a)) return a;
    if (isPointerLikeType(b)) return b;
    const isUnsigned = (a.isUnsigned && a.bits >= 32) || (b.isUnsigned && b.bits >= 32);
    const bits: 8 | 16 | 32 | 64 = a.bits === 64 || b.bits === 64 ? 64 : 32;
    return makeIntType(isUnsigned, bits);
  }

  // -------------------------------------------------------------------------
  // Type Compatibility, Sign Compare, Format String Checks
  // -------------------------------------------------------------------------

  private isExplicitCast(node: SyntaxNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur.type === "CastExpression") return true;
      if (cur.type === "Expression" || cur.type === "PostfixExpression") {
        cur = cur.namedChildren[0] ?? null;
      } else if (cur.type === "UnaryExpression") {
        const op = getUnaryOperator(cur);
        if (!op && cur.namedChildren.length === 1) {
          cur = cur.namedChildren[0] ?? null;
        } else {
          break;
        }
      } else {
        break;
      }
    }
    return false;
  }

  private isStrictAliasingViolation(targetType: CTypeInfo, sourceType: CTypeInfo, valNode: SyntaxNode | null): boolean {
    if (targetType.base === "unknown" || sourceType.base === "unknown") return false;
    if (targetType.isFunctionPointer || sourceType.isFunctionPointer) return false;
    const tDepth = targetType.pointerDepth + (targetType.isArray ? 1 : 0);
    const sDepth = sourceType.pointerDepth + (sourceType.isArray ? 1 : 0);
    if (tDepth === 0 || sDepth === 0) return false;
    if (this.isNullPointerExpr(valNode)) return false;

    // Casting to/from void* or character types (char*, signed/unsigned char*, uint8_t*/int8_t*) is legal in C11
    if ((targetType.base === "void" && tDepth === 1) || (sourceType.base === "void" && sDepth === 1)) {
      return false;
    }
    if ((targetType.base === "char" && tDepth === 1) || (sourceType.base === "char" && sDepth === 1)) {
      return false;
    }
    if (
      (targetType.base === "int" && targetType.bits === 8 && tDepth === 1) ||
      (sourceType.base === "int" && sourceType.bits === 8 && sDepth === 1)
    ) {
      return false;
    }

    if (tDepth !== sDepth) return true;
    if (targetType.base !== sourceType.base) return true;
    if (
      (targetType.base === "struct" || targetType.base === "union" || targetType.base === "enum") &&
      targetType.name !== sourceType.name
    ) {
      return true;
    }
    if (targetType.base === "int" && sourceType.base === "int" && targetType.bits !== sourceType.bits) {
      return true;
    }
    return false;
  }

  private isPointerCompatible(lhsType: CTypeInfo, rhsType: CTypeInfo): boolean {
    const lhsDepth = lhsType.pointerDepth + (lhsType.isArray ? 1 : 0);
    const rhsDepth = rhsType.pointerDepth + (rhsType.isArray ? 1 : 0);
    const lhsPointeeConst = lhsType.isArray ? lhsType.isConst : lhsType.pointeeConst;
    const rhsPointeeConst = rhsType.isArray ? rhsType.isConst : rhsType.pointeeConst;

    // Discarding `const` qualifier from pointee
    if (rhsPointeeConst && !lhsPointeeConst) {
      return false;
    }

    const lhsVoidPtr = lhsType.base === "void" && lhsDepth === 1 && !lhsType.isFunctionPointer;
    const rhsVoidPtr = rhsType.base === "void" && rhsDepth === 1 && !rhsType.isFunctionPointer;
    if (lhsVoidPtr || rhsVoidPtr) {
      return true;
    }

    if (lhsDepth !== rhsDepth) {
      return false;
    }

    if (lhsType.isFunctionPointer || rhsType.isFunctionPointer) {
      return Boolean(lhsType.isFunctionPointer && rhsType.isFunctionPointer);
    }

    if (lhsType.base !== rhsType.base) {
      return false;
    }

    if (
      (lhsType.base === "struct" || lhsType.base === "union" || lhsType.base === "enum") &&
      lhsType.name !== rhsType.name
    ) {
      return false;
    }

    if (lhsType.base === "int" && rhsType.base === "int") {
      if (lhsType.bits !== rhsType.bits || lhsType.isUnsigned !== rhsType.isUnsigned) {
        return false;
      }
    }

    if (lhsType.base === "char" && rhsType.base === "char") {
      if (lhsType.isUnsigned !== rhsType.isUnsigned || lhsType.isSigned !== rhsType.isSigned) {
        return false;
      }
    }

    return true;
  }

  private checkAssignmentTypeCompatibility(
    lhsType: CTypeInfo,
    rhsType: CTypeInfo,
    rhsNode: SyntaxNode | null,
    diagNode: SyntaxNode,
  ): void {
    if (lhsType.base === "unknown" || rhsType.base === "unknown") return;

    // M8410: Implicit lossy float/double -> integer conversion (when not explicitly cast)
    if (
      isIntegerLikeType(lhsType) &&
      lhsType.base !== "bool" &&
      isFloatingType(rhsType) &&
      !this.isExplicitCast(rhsNode)
    ) {
      const rhsIv = this.getFormalInterval(rhsNode);
      if (rhsIv && Number.isFinite(rhsIv.min) && rhsIv.min === rhsIv.max && Number.isInteger(rhsIv.min)) {
        const minAllowed = lhsType.isUnsigned
          ? 0
          : lhsType.bits === 8
            ? -128
            : lhsType.bits === 16
              ? -32768
              : lhsType.bits === 32
                ? -2147483648
                : Number.MIN_SAFE_INTEGER;
        const maxAllowed = lhsType.isUnsigned
          ? lhsType.bits === 8
            ? 255
            : lhsType.bits === 16
              ? 65535
              : lhsType.bits === 32
                ? 4294967295
                : Number.MAX_SAFE_INTEGER
          : lhsType.bits === 8
            ? 127
            : lhsType.bits === 16
              ? 32767
              : lhsType.bits === 32
                ? 2147483647
                : Number.MAX_SAFE_INTEGER;
        if (rhsIv.min >= minAllowed && rhsIv.min <= maxAllowed) {
          return;
        }
      }
      this.emit(
        CErrorCode.IMPLICIT_LOSSY_CONVERSION,
        CErrorCode.IMPLICIT_LOSSY_CONVERSION.message(rhsType.name, lhsType.name),
        diagNode,
      );
      return;
    }

    const lhsPtr = isPointerLikeType(lhsType);
    const rhsPtr = isPointerLikeType(rhsType);

    if (lhsPtr && !rhsPtr) {
      // Allow NULL / integer 0
      if (this.isNullPointerExpr(rhsNode)) return;
      this.emit(
        CErrorCode.TYPE_MISMATCH,
        CErrorCode.TYPE_MISMATCH.message(formatTypeForDisplay(lhsType), formatTypeForDisplay(rhsType)),
        diagNode,
      );
      return;
    }

    if (!lhsPtr && rhsPtr) {
      this.emit(
        CErrorCode.TYPE_MISMATCH,
        CErrorCode.TYPE_MISMATCH.message(formatTypeForDisplay(lhsType), formatTypeForDisplay(rhsType)),
        diagNode,
      );
      return;
    }

    if (lhsPtr && rhsPtr) {
      if (!this.isExplicitCast(rhsNode) && !this.isPointerCompatible(lhsType, rhsType)) {
        this.emit(
          CErrorCode.INCOMPATIBLE_POINTER_TYPE,
          CErrorCode.INCOMPATIBLE_POINTER_TYPE.message(formatTypeForDisplay(lhsType), formatTypeForDisplay(rhsType)),
          diagNode,
        );
      }
      return;
    }

    if ((lhsType.base === "struct" || lhsType.base === "union") && lhsType.name !== rhsType.name) {
      this.emit(CErrorCode.TYPE_MISMATCH, CErrorCode.TYPE_MISMATCH.message(lhsType.name, rhsType.name), diagNode);
    }
  }

  private checkReturnTypeCompatibility(
    retType: CTypeInfo,
    valType: CTypeInfo,
    valNode: SyntaxNode,
    diagNode: SyntaxNode,
  ): void {
    if (retType.base === "unknown" || valType.base === "unknown") return;

    const retPtr = isPointerLikeType(retType);
    const valPtr = isPointerLikeType(valType);

    if (retPtr && !valPtr) {
      if (this.isNullPointerExpr(valNode)) return;
      this.emit(
        CErrorCode.INCOMPATIBLE_RETURN_TYPE,
        CErrorCode.INCOMPATIBLE_RETURN_TYPE.message(
          this.currentFunctionName ?? "",
          formatTypeForDisplay(retType),
          formatTypeForDisplay(valType),
        ),
        diagNode,
      );
      return;
    }

    if (!retPtr && valPtr) {
      this.emit(
        CErrorCode.INCOMPATIBLE_RETURN_TYPE,
        CErrorCode.INCOMPATIBLE_RETURN_TYPE.message(
          this.currentFunctionName ?? "",
          formatTypeForDisplay(retType),
          formatTypeForDisplay(valType),
        ),
        diagNode,
      );
      return;
    }

    if (retPtr && valPtr) {
      if (!this.isExplicitCast(valNode) && !this.isPointerCompatible(retType, valType)) {
        this.emit(
          CErrorCode.INCOMPATIBLE_POINTER_TYPE,
          CErrorCode.INCOMPATIBLE_POINTER_TYPE.message(formatTypeForDisplay(retType), formatTypeForDisplay(valType)),
          diagNode,
        );
      }
      return;
    }

    if ((retType.base === "struct" || retType.base === "union") && retType.name !== valType.name) {
      this.emit(
        CErrorCode.INCOMPATIBLE_RETURN_TYPE,
        CErrorCode.INCOMPATIBLE_RETURN_TYPE.message(this.currentFunctionName ?? "", retType.name, valType.name),
        diagNode,
      );
    }
  }

  private checkCallArguments(
    fnName: string,
    sig: FuncSig,
    args: SyntaxNode[],
    argTypes: CTypeInfo[],
    callNode: SyntaxNode,
  ): void {
    if (!sig.isVariadic && args.length !== sig.params.length) {
      this.emit(
        CErrorCode.TYPE_MISMATCH,
        CErrorCode.TYPE_MISMATCH.message(
          `${sig.params.length} argument(s) to '${fnName}'`,
          `${args.length} argument(s)`,
        ),
        callNode,
      );
      return;
    }
    if (sig.isVariadic && args.length < sig.params.length) {
      this.emit(
        CErrorCode.TYPE_MISMATCH,
        CErrorCode.TYPE_MISMATCH.message(
          `at least ${sig.params.length} argument(s) to '${fnName}'`,
          `${args.length} argument(s)`,
        ),
        callNode,
      );
      return;
    }

    const checkCount = Math.min(args.length, sig.params.length);
    for (let i = 0; i < checkCount; i++) {
      const pType = sig.params[i]!;
      const aType = argTypes[i]!;
      const aNode = args[i]!;
      if (pType.base === "unknown" || aType.base === "unknown") continue;

      const pPtr = isPointerLikeType(pType);
      const aPtr = isPointerLikeType(aType);
      if (pPtr !== aPtr) {
        if (pPtr && this.isNullPointerExpr(aNode)) continue;
        this.emit(
          CErrorCode.TYPE_MISMATCH,
          CErrorCode.TYPE_MISMATCH.message(formatTypeForDisplay(pType), formatTypeForDisplay(aType)),
          aNode,
        );
      } else if (pPtr && aPtr) {
        if (!this.isExplicitCast(aNode) && !this.isPointerCompatible(pType, aType)) {
          this.emit(
            CErrorCode.INCOMPATIBLE_POINTER_TYPE,
            CErrorCode.INCOMPATIBLE_POINTER_TYPE.message(formatTypeForDisplay(pType), formatTypeForDisplay(aType)),
            aNode,
          );
        }
      } else if ((pType.base === "struct" || pType.base === "union") && pType.name !== aType.name) {
        this.emit(CErrorCode.TYPE_MISMATCH, CErrorCode.TYPE_MISMATCH.message(pType.name, aType.name), aNode);
      }
    }
  }

  private sizeofBaseType(t: CTypeInfo): number {
    if (t.pointerDepth > 0 || t.isFunctionPointer) return 8;
    if (t.base === "char" || t.base === "bool") return 1;
    if (t.base === "float") return 4;
    if (t.base === "double") return 8;
    if (t.base === "int") return Math.max(1, t.bits / 8);
    return 1;
  }

  private estimateMinSprintfBytes(rawFmtLiteral: string, fmtArgs: SyntaxNode[]): number {
    const inner = unquoteStringLiteral(rawFmtLiteral);
    let total = 0;
    let i = 0;
    let argCursor = 0;

    while (i < inner.length) {
      const ch = inner.charCodeAt(i);
      if (ch === 92) {
        // escape sequence
        i++;
        if (i >= inner.length) break;
        const esc = inner.charCodeAt(i);
        if (esc === 120) {
          i++;
          while (i < inner.length && isHexDigit(inner.charCodeAt(i))) i++;
          total++;
        } else if (isOctDigit(esc)) {
          const octStart = i;
          let octLen = 0;
          while (i < inner.length && octLen < 3 && isOctDigit(inner.charCodeAt(i))) {
            i++;
            octLen++;
          }
          if (Number.parseInt(inner.slice(octStart, i), 8) === 0) break;
          total++;
        } else {
          i++;
          total++;
        }
        continue;
      }

      if (ch !== 37) {
        // not '%'
        total++;
        i++;
        continue;
      }

      i++;
      if (i < inner.length && inner.charCodeAt(i) === 37) {
        total++;
        i++;
        continue;
      }

      // Skip flags
      while (i < inner.length) {
        const fc = inner.charCodeAt(i);
        if (fc === 45 || fc === 43 || fc === 32 || fc === 35 || fc === 48) i++;
        else break;
      }
      // Width
      let minWidth = 0;
      if (i < inner.length && inner.charCodeAt(i) === 42) {
        argCursor++;
        i++;
      } else {
        const wStart = i;
        while (i < inner.length && isDigit(inner.charCodeAt(i))) i++;
        if (i > wStart) minWidth = Number.parseInt(inner.slice(wStart, i), 10);
      }
      // Precision
      if (i < inner.length && inner.charCodeAt(i) === 46) {
        i++;
        if (i < inner.length && inner.charCodeAt(i) === 42) {
          argCursor++;
          i++;
        } else {
          while (i < inner.length && isDigit(inner.charCodeAt(i))) i++;
        }
      }
      // Length mod
      if (i < inner.length) {
        const lc = inner[i]!;
        const nx = i + 1 < inner.length ? inner[i + 1]! : "";
        if ((lc === "h" && nx === "h") || (lc === "l" && nx === "l")) i += 2;
        else if (lc === "h" || lc === "l" || lc === "z" || lc === "t" || lc === "j" || lc === "L") i++;
      }
      // Conversion
      if (i < inner.length) {
        const conv = inner[i]!;
        i++;
        const argNode = fmtArgs[argCursor++];
        let specMin = 0;
        if (conv === "s") {
          const argUnwrapped = argNode ? unwrapParensAndExpr(argNode) : null;
          const argStr = argUnwrapped?.type === "PrimaryExpression" ? argUnwrapped.childForFieldName("string") : null;
          specMin = argStr ? measureCStringLiteralBytes(argStr.text) : 0;
        } else if (conv === "c") {
          specMin = 1;
        } else if (conv === "d" || conv === "i" || conv === "u" || conv === "o" || conv === "x" || conv === "X") {
          const cVal = argNode ? this.evalConstExpr(argNode) : null;
          if (cVal !== null && Number.isFinite(cVal)) {
            const iv = Math.trunc(cVal);
            if (conv === "d" || conv === "i") specMin = String(iv).length;
            else if (conv === "u") specMin = String(iv >>> 0).length;
            else if (conv === "x" || conv === "X") specMin = (iv >>> 0).toString(16).length;
            else specMin = (iv >>> 0).toString(8).length;
          } else {
            specMin = 1;
          }
        } else {
          specMin = 1;
        }
        total += Math.max(minWidth, specMin);
      }
    }

    return total + 1; // NUL terminator
  }

  private checkUnsafeBufferCopy(calleeName: string, args: SyntaxNode[], callNode: SyntaxNode): void {
    if (args.length < 2) return;
    const destInner = unwrapParensAndExpr(args[0]!);
    if (!destInner || destInner.type !== "PrimaryExpression") return;
    const destName = destInner.childForFieldName("name")?.text.trim() ?? "";
    if (!destName) return;

    const sym = this.lookupVar(destName);
    if (sym?.isParam) return; // array parameters decay to pointers
    const bound = sym?.type.arrayBound ?? this.declaredBounds[destName];
    if (bound === undefined) return;

    const elemBytes = sym ? this.sizeofBaseType(sym.type) : 1;
    const capacity = bound * elemBytes;

    if (calleeName === "strcpy") {
      const srcInner = unwrapParensAndExpr(args[1]!);
      const strNode = srcInner?.type === "PrimaryExpression" ? srcInner.childForFieldName("string") : null;
      if (strNode) {
        const needed = measureCStringLiteralBytes(strNode.text) + 1;
        if (needed > capacity) {
          this.emit(
            CErrorCode.UNSAFE_BUFFER_COPY,
            CErrorCode.UNSAFE_BUFFER_COPY.message(calleeName, needed, destName, capacity),
            callNode,
          );
        }
      }
    } else if (calleeName === "memcpy" || calleeName === "memmove" || calleeName === "strncpy") {
      if (args.length < 3) return;
      const copySize = this.evalConstExpr(args[2]!);
      if (copySize !== null && copySize > capacity) {
        this.emit(
          CErrorCode.UNSAFE_BUFFER_COPY,
          CErrorCode.UNSAFE_BUFFER_COPY.message(calleeName, copySize, destName, capacity),
          callNode,
        );
      }
    } else if (calleeName === "sprintf") {
      const fmtInner = unwrapParensAndExpr(args[1]!);
      const strNode = fmtInner?.type === "PrimaryExpression" ? fmtInner.childForFieldName("string") : null;
      if (strNode) {
        const needed = this.estimateMinSprintfBytes(strNode.text, args.slice(2));
        if (needed > capacity) {
          this.emit(
            CErrorCode.UNSAFE_BUFFER_COPY,
            CErrorCode.UNSAFE_BUFFER_COPY.message(calleeName, needed, destName, capacity),
            callNode,
          );
        }
      }
    }
  }

  private checkSignCompare(
    lt: CTypeInfo,
    rt: CTypeInfo,
    leftNode: SyntaxNode | null,
    rightNode: SyntaxNode | null,
    diagNode: SyntaxNode,
  ): void {
    if (lt.base !== "int" || rt.base !== "int") return;
    if (isPointerLikeType(lt) || isPointerLikeType(rt)) return;

    const leftUnsigned = lt.isUnsigned && lt.bits >= 32;
    const rightUnsigned = rt.isUnsigned && rt.bits >= 32;
    const leftSigned = lt.isSigned;
    const rightSigned = rt.isSigned;

    if ((leftUnsigned && rightSigned) || (rightUnsigned && leftSigned)) {
      const lIv = this.getFormalInterval(leftNode);
      const rIv = this.getFormalInterval(rightNode);
      if (
        lIv &&
        rIv &&
        Number.isFinite(lIv.min) &&
        Number.isFinite(lIv.max) &&
        Number.isFinite(rIv.min) &&
        Number.isFinite(rIv.max) &&
        lIv.min >= 0 &&
        lIv.max <= 2147483647 &&
        rIv.min >= 0 &&
        rIv.max <= 2147483647
      ) {
        return;
      }
    }

    if (leftUnsigned && rightSigned) {
      if (this.isNonNegativeIntConstantExpr(rightNode)) return;
      this.emit(CErrorCode.SIGN_COMPARE, CErrorCode.SIGN_COMPARE.message(lt.name, rt.name), diagNode);
    } else if (rightUnsigned && leftSigned) {
      if (this.isNonNegativeIntConstantExpr(leftNode)) return;
      this.emit(CErrorCode.SIGN_COMPARE, CErrorCode.SIGN_COMPARE.message(lt.name, rt.name), diagNode);
    }
  }

  private isFormatStringLiteralExpr(node: SyntaxNode | null): boolean {
    const n = unwrapParensAndExpr(node);
    if (!n) return false;
    if (n.type === "PrimaryExpression") {
      return Boolean(n.childForFieldName("string"));
    }
    if (n.type === "ConditionalExpression") {
      return (
        this.isFormatStringLiteralExpr(n.childForFieldName("consequence")) &&
        this.isFormatStringLiteralExpr(n.childForFieldName("alternative"))
      );
    }
    return false;
  }

  private checkFormatStringCall(
    calleeName: string,
    args: SyntaxNode[],
    argTypes: CTypeInfo[],
    callNode: SyntaxNode,
  ): void {
    const isScanf = SCANF_FAMILY.has(calleeName);
    const fmtIdx = (isScanf ? SCANF_FAMILY.get(calleeName) : PRINTF_FAMILY.get(calleeName)) ?? 0;
    if (fmtIdx >= args.length) return;

    const fmtNode = unwrapParensAndExpr(args[fmtIdx]!);
    const strNode = fmtNode?.type === "PrimaryExpression" ? fmtNode.childForFieldName("string") : null;
    if (!strNode) {
      // M8427: -Wformat-security — non-literal format string with no extra format arguments
      if (!isScanf && !this.isFormatStringLiteralExpr(args[fmtIdx]!) && args.length === fmtIdx + 1) {
        this.emit(CErrorCode.FORMAT_SECURITY, CErrorCode.FORMAT_SECURITY.message(calleeName), args[fmtIdx]!);
      }
      return;
    }

    const fmt = unquoteStringLiteral(strNode.text);
    const specs: { spec: string; lengthMod: string; conv: string }[] = [];

    // Pure character-index parser for C format specifiers
    let i = 0;
    while (i < fmt.length) {
      if (fmt.charCodeAt(i) !== 37) {
        // Not '%'
        i++;
        continue;
      }
      const specStart = i;
      i++;
      if (i < fmt.length && fmt.charCodeAt(i) === 37) {
        // Escaped '%%'
        i++;
        continue;
      }
      if (isScanf && i < fmt.length && fmt.charCodeAt(i) === 42) {
        // scanf assignment suppression '%*d' consumes no argument
        i++;
      }
      // Flags: '-', '+', ' ', '#', '0'
      while (i < fmt.length) {
        const c = fmt.charCodeAt(i);
        if (c === 45 || c === 43 || c === 32 || c === 35 || c === 48) i++;
        else break;
      }
      // Width: digits or '*'
      if (!isScanf && i < fmt.length && fmt.charCodeAt(i) === 42) {
        specs.push({ spec: "%*", lengthMod: "", conv: "*" });
        i++;
      } else {
        while (i < fmt.length && isDigit(fmt.charCodeAt(i))) i++;
      }
      // Precision: '.' followed by digits or '*'
      if (i < fmt.length && fmt.charCodeAt(i) === 46) {
        i++;
        if (!isScanf && i < fmt.length && fmt.charCodeAt(i) === 42) {
          specs.push({ spec: "%.*", lengthMod: "", conv: "*" });
          i++;
        } else {
          while (i < fmt.length && isDigit(fmt.charCodeAt(i))) i++;
        }
      }
      // Length modifier: hh, h, ll, l, z, t, j, L
      let lengthMod = "";
      if (i < fmt.length) {
        const c = fmt[i]!;
        const next = i + 1 < fmt.length ? fmt[i + 1]! : "";
        if ((c === "h" && next === "h") || (c === "l" && next === "l")) {
          lengthMod = c + next;
          i += 2;
        } else if (c === "h" || c === "l" || c === "z" || c === "t" || c === "j" || c === "L") {
          lengthMod = c;
          i++;
        }
      }
      // Conversion specifier
      if (i < fmt.length) {
        const conv = fmt[i]!;
        i++;
        // Check if assignment-suppressed scanf
        const suppressed = isScanf && fmt.charCodeAt(specStart + 1) === 42;
        if (!suppressed) {
          specs.push({ spec: fmt.slice(specStart, i), lengthMod, conv });
        }
      }
    }

    const suppliedCount = args.length - (fmtIdx + 1);
    if (suppliedCount < specs.length) {
      this.emit(
        CErrorCode.FORMAT_STRING_MISMATCH,
        CErrorCode.FORMAT_STRING_MISMATCH.message(
          `format expects ${specs.length} argument(s) in '${calleeName}', got ${suppliedCount}`,
        ),
        callNode,
      );
      return;
    }
    if (suppliedCount > specs.length) {
      this.emit(
        CErrorCode.FORMAT_STRING_MISMATCH,
        CErrorCode.FORMAT_STRING_MISMATCH.message(
          `too many arguments for format in '${calleeName}': expects ${specs.length}, got ${suppliedCount}`,
        ),
        callNode,
      );
    }

    const checkCount = Math.min(specs.length, suppliedCount);
    for (let k = 0; k < checkCount; k++) {
      const sp = specs[k]!;
      const argIdx = fmtIdx + 1 + k;
      const aType = argTypes[argIdx]!;
      const aNode = args[argIdx]!;
      if (aType.base === "unknown") continue;

      const isPtr = isPointerLikeType(aType);
      const isFlt = isFloatingType(aType);
      const isInt = isIntegerLikeType(aType);

      if (sp.conv === "*") {
        if (!isInt) {
          this.emit(
            CErrorCode.FORMAT_STRING_MISMATCH,
            CErrorCode.FORMAT_STRING_MISMATCH.message(
              `field width '*' expects 'int', got '${formatTypeForDisplay(aType)}'`,
            ),
            aNode,
          );
        }
        continue;
      }

      if (isScanf) {
        if (!isPtr) {
          this.emit(
            CErrorCode.FORMAT_STRING_MISMATCH,
            CErrorCode.FORMAT_STRING_MISMATCH.message(
              `format '${sp.spec}' in '${calleeName}' expects a pointer argument, got '${formatTypeForDisplay(aType)}'`,
            ),
            aNode,
          );
          continue;
        }
        if (
          (sp.conv === "d" || sp.conv === "i" || sp.conv === "u") &&
          (aType.base === "float" || aType.base === "double")
        ) {
          this.emit(
            CErrorCode.FORMAT_STRING_MISMATCH,
            CErrorCode.FORMAT_STRING_MISMATCH.message(
              `format '${sp.spec}' expects pointer to integer, got '${formatTypeForDisplay(aType)}'`,
            ),
            aNode,
          );
        } else if (sp.conv === "f" || sp.conv === "e" || sp.conv === "g") {
          const wantDouble = sp.lengthMod === "l";
          if (wantDouble && aType.base !== "double") {
            this.emit(
              CErrorCode.FORMAT_STRING_MISMATCH,
              CErrorCode.FORMAT_STRING_MISMATCH.message(
                `format '${sp.spec}' expects 'double *', got '${formatTypeForDisplay(aType)}'`,
              ),
              aNode,
            );
          } else if (!wantDouble && aType.base !== "float") {
            this.emit(
              CErrorCode.FORMAT_STRING_MISMATCH,
              CErrorCode.FORMAT_STRING_MISMATCH.message(
                `format '${sp.spec}' expects 'float *', got '${formatTypeForDisplay(aType)}'`,
              ),
              aNode,
            );
          }
        }
        continue;
      }

      // printf-family checks
      switch (sp.conv) {
        case "d":
        case "i":
        case "u":
        case "o":
        case "x":
        case "X": {
          if (isFlt || isPtr) {
            this.emit(
              CErrorCode.FORMAT_STRING_MISMATCH,
              CErrorCode.FORMAT_STRING_MISMATCH.message(
                `format '${sp.spec}' expects integer argument, got '${formatTypeForDisplay(aType)}'`,
              ),
              aNode,
            );
          } else if (
            isInt &&
            aType.bits === 64 &&
            sp.lengthMod !== "l" &&
            sp.lengthMod !== "ll" &&
            sp.lengthMod !== "z"
          ) {
            this.emit(
              CErrorCode.FORMAT_STRING_MISMATCH,
              CErrorCode.FORMAT_STRING_MISMATCH.message(
                `format '${sp.spec}' expects 'int', got '${formatTypeForDisplay(aType)}'`,
              ),
              aNode,
            );
          }
          break;
        }
        case "f":
        case "F":
        case "e":
        case "E":
        case "g":
        case "G":
        case "a":
        case "A": {
          if (!isFlt) {
            this.emit(
              CErrorCode.FORMAT_STRING_MISMATCH,
              CErrorCode.FORMAT_STRING_MISMATCH.message(
                `format '${sp.spec}' expects 'double', got '${formatTypeForDisplay(aType)}'`,
              ),
              aNode,
            );
          }
          break;
        }
        case "s": {
          if (!isPtr || (aType.base !== "char" && aType.base !== "void")) {
            this.emit(
              CErrorCode.FORMAT_STRING_MISMATCH,
              CErrorCode.FORMAT_STRING_MISMATCH.message(
                `format '${sp.spec}' expects 'char *', got '${formatTypeForDisplay(aType)}'`,
              ),
              aNode,
            );
          }
          break;
        }
        case "c": {
          if (!isInt) {
            this.emit(
              CErrorCode.FORMAT_STRING_MISMATCH,
              CErrorCode.FORMAT_STRING_MISMATCH.message(
                `format '${sp.spec}' expects character/int argument, got '${formatTypeForDisplay(aType)}'`,
              ),
              aNode,
            );
          }
          break;
        }
        case "p": {
          if (!isPtr && !this.isNullPointerExpr(aNode)) {
            this.emit(
              CErrorCode.FORMAT_STRING_MISMATCH,
              CErrorCode.FORMAT_STRING_MISMATCH.message(
                `format '${sp.spec}' expects 'void *', got '${formatTypeForDisplay(aType)}'`,
              ),
              aNode,
            );
          }
          break;
        }
        default:
          break;
      }
    }
  }
}

function normalizeExternalMacros(
  externalMacros?: Map<string, string> | Record<string, string>,
): Map<string, string> | undefined {
  if (!externalMacros) return undefined;
  if (externalMacros instanceof Map) return new Map(externalMacros);
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(externalMacros)) {
    out.set(k, v);
  }
  return out;
}

function normalizeExternalFuncMacros(
  externalFuncMacros?: Map<string, CFuncMacroDef> | Record<string, CFuncMacroDef>,
): Map<string, CFuncMacroDef> | undefined {
  if (!externalFuncMacros) return undefined;
  if (externalFuncMacros instanceof Map) return new Map(externalFuncMacros);
  const out = new Map<string, CFuncMacroDef>();
  for (const [k, v] of Object.entries(externalFuncMacros)) {
    out.set(k, v);
  }
  return out;
}

function normalizeStdHeaders(includedStdHeaders?: Set<string> | string[]): Set<string> | undefined {
  if (!includedStdHeaders) return undefined;
  return new Set(includedStdHeaders);
}

/**
 * Extracts `typedef`s, `struct`/`union`/`enum` definitions, `#define` macros,
 * and `extern`/prototype/inline function declarations from a C header using the
 * WASM GLR parser (zero regex).
 */
const stdHeaderSymbolCache = new Map<string, CHeaderSymbols>();
const stdHeaderSymbolBuilding = new Set<string>();

/**
 * Extracts and caches symbols declared by a built-in cleanroom `libc` header.
 */
export function getStdCHeaderSymbols(headerName: string): CHeaderSymbols | undefined {
  const cached = stdHeaderSymbolCache.get(headerName);
  if (cached) return cached;
  const headerSource = C_STD_LIB_HEADERS[headerName];
  if (headerSource === undefined || stdHeaderSymbolBuilding.has(headerName)) return undefined;

  stdHeaderSymbolBuilding.add(headerName);
  try {
    const syms = extractCHeaderSymbols(headerSource, {
      externalMacros: { __MODELSCRIPT__: "1" },
    });
    stdHeaderSymbolCache.set(headerName, syms);
    return syms;
  } finally {
    stdHeaderSymbolBuilding.delete(headerName);
  }
}

export function extractCHeaderSymbols(source: string, options: CLintOptions = {}): CHeaderSymbols {
  const initialMacros = normalizeExternalMacros(options.externalMacros);
  const initialFuncMacros = normalizeExternalFuncMacros(options.externalFuncMacros);
  const initialStdHeaders = normalizeStdHeaders(options.includedStdHeaders);
  const { blanked, macros, macroValues, funcMacros, includedStdHeaders } = preprocessCSource(
    source,
    initialMacros,
    initialFuncMacros,
    initialStdHeaders,
  );
  const parser = getOrLoadLanguageWasmParser("c", import.meta.url, createWasmParserSync);
  const tree = parser.parse(blanked);
  const linter = new CSourceLinter(blanked, macros, macroValues, funcMacros, includedStdHeaders, options, true);
  if (tree?.rootNode) {
    linter.collectHeaderSymbols(tree.rootNode as SyntaxNode);
  }
  return linter.exportHeaderSymbols(macroValues);
}

export function lintCSource(source: string, options: CLintOptions = {}): CDiagnostic[] {
  const initialMacros = normalizeExternalMacros(options.externalMacros);
  const initialFuncMacros = normalizeExternalFuncMacros(options.externalFuncMacros);
  const initialStdHeaders = normalizeStdHeaders(options.includedStdHeaders);
  const { blanked, macros, macroValues, funcMacros, includedStdHeaders } = preprocessCSource(
    source,
    initialMacros,
    initialFuncMacros,
    initialStdHeaders,
  );
  const parser = getOrLoadLanguageWasmParser("c", import.meta.url, createWasmParserSync);
  const tree = parser.parse(blanked);
  if (!tree?.rootNode) return [];
  const linter = new CSourceLinter(blanked, macros, macroValues, funcMacros, includedStdHeaders, options);
  linter.run(tree.rootNode as SyntaxNode);
  return linter.diagnostics;
}
