// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CST-Driven Static Analysis and Pre-Flight Linter Engine for Fortran.
 *
 * Uses the native WebAssembly GLR parser (`SyntaxNode` CST) and pure character-loop
 * source normalization (ZERO regexes) to implement M4070–M4084 and M4086–M4104.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync, type SyntaxNode } from "../../src-gen/bindings.js";
import {
  normalizeFortranSource,
  type NormalizedFortran,
  type NormalizedSpanLocation,
  type NormalizeFortranOptions,
} from "./normalize.js";

export type FortranDiagnosticTag = "unnecessary" | "deprecated";

export interface FortranRelatedLocation {
  message: string;
  uri?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface FortranDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  startOffset: number;
  endOffset: number;
  line: number;
  column: number;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  tags?: FortranDiagnosticTag[] | undefined;
  relatedInformation?: FortranRelatedLocation[] | undefined;
}

export const FortranErrorCode = {
  UNDECLARED_VARIABLE: {
    code: 4070,
    id: "M4070",
    rule: "undeclared-variable",
    severity: "error" as const,
    message: (varName: string) => `Variable '${varName}' referenced without declaration under strict typing.`,
  },
  UNINITIALIZED_VARIABLE: {
    code: 4071,
    id: "M4071",
    rule: "uninitialized-variable",
    severity: "warning" as const,
    message: (varName: string) => `Variable '${varName}' may be used before being assigned a value.`,
  },
  CONSTANT_DIVISION_BY_ZERO: {
    code: 4072,
    id: "M4072",
    rule: "constant-division-by-zero",
    severity: "error" as const,
    message: () => `Division by constant zero detected in arithmetic expression.`,
  },
  STORAGE_BOUNDS_OVERFLOW: {
    code: 4073,
    id: "M4073",
    rule: "storage-bounds-overflow",
    severity: "error" as const,
    message: (arrayName: string, index: number, maxCapacity: number) =>
      `Storage array index ${arrayName}(${index}) exceeds allocated capacity of ${maxCapacity}.`,
  },
  DEAD_CODE_AFTER_RETURN: {
    code: 4074,
    id: "M4074",
    rule: "dead-code-after-return",
    severity: "warning" as const,
    tags: ["unnecessary"] as FortranDiagnosticTag[],
    message: () => `Unreachable statements detected following unconditional RETURN.`,
  },
  DO_LOOP_INDEX_MUTATION: {
    code: 4075,
    id: "M4075",
    rule: "do-loop-index-mutation",
    severity: "error" as const,
    message: (indexVar: string) => `DO-loop index variable '${indexVar}' is modified within its loop body.`,
  },
  PROCEDURAL_ALGEBRAIC_LOOP: {
    code: 4076,
    id: "M4076",
    rule: "procedural-algebraic-loop",
    severity: "warning" as const,
    message: (cycleStr: string) =>
      `Algebraic cycle detected among procedural assignments without time-step lag: ${cycleStr}.`,
  },
  COMMON_BLOCK_MISMATCH: {
    code: 4077,
    id: "M4077",
    rule: "common-block-mismatch",
    severity: "error" as const,
    message: (blockName: string, reason: string) => `COMMON block '/${blockName}/' definition conflict: ${reason}.`,
  },
  ARRAY_DIMENSION_UNDERFLOW: {
    code: 4078,
    id: "M4078",
    rule: "array-dimension-underflow",
    severity: "error" as const,
    message: (arrName: string, dim: number) =>
      `Array '${arrName}' declared with non-positive dimension size (${dim} <= 0).`,
  },
  OBSOLETE_ARITHMETIC_IF: {
    code: 4079,
    id: "M4079",
    rule: "obsolete-arithmetic-if",
    severity: "info" as const,
    tags: ["deprecated"] as FortranDiagnosticTag[],
    message: () => `Three-way arithmetic IF is obsolescent; prefer structured IF/THEN/ELSE.`,
  },
  IDENTIFIER_MISMATCH: {
    code: 4080,
    id: "M4080",
    rule: "identifier-mismatch",
    severity: "error" as const,
    message: (unitKind: string, startName: string, endName: string) =>
      `End ${unitKind} identifier '${endName}' does not match '${startName}'.`,
  },
  INTENT_IN_MUTATION: {
    code: 4081,
    id: "M4081",
    rule: "intent-in-mutation",
    severity: "error" as const,
    message: (varName: string) => `Dummy argument '${varName}' declared with 'INTENT(IN)' cannot be modified.`,
  },
  INVALID_STATEMENT_SYNTAX: {
    code: 4082,
    id: "M4082",
    rule: "invalid-statement-syntax",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in Fortran statement: ${detail}.`,
  },
  UNCLOSED_BLOCK: {
    code: 4083,
    id: "M4083",
    rule: "unclosed-block",
    severity: "error" as const,
    message: (blockName: string) => `Unclosed or mismatched '${blockName}' block structure.`,
  },
  MATH_DOMAIN_VIOLATION: {
    code: 4084,
    id: "M4084",
    rule: "math-domain-violation",
    severity: "error" as const,
    message: (fnName: string, argVal: string) =>
      `Intrinsic math function '${fnName}' evaluated outside its real domain with argument '${argVal}'.`,
  },
  TYPE_MISMATCH: {
    code: 4086,
    id: "M4086",
    rule: "type-mismatch",
    severity: "error" as const,
    message: (lhsType: string, rhsType: string) =>
      `Type mismatch in expression or assignment: cannot convert '${rhsType}' to '${lhsType}'.`,
  },
  UNUSED_VARIABLE: {
    code: 4087,
    id: "M4087",
    rule: "unused-variable",
    severity: "warning" as const,
    tags: ["unnecessary"] as FortranDiagnosticTag[],
    message: (varName: string) => `Unused local variable '${varName}' declared but never referenced.`,
  },
  DUPLICATE_DECLARATION: {
    code: 4088,
    id: "M4088",
    rule: "duplicate-declaration",
    severity: "error" as const,
    message: (varName: string) => `Symbol '${varName}' already declared in the current scope.`,
  },
  PURE_PROCEDURE_VIOLATION: {
    code: 4089,
    id: "M4089",
    rule: "pure-procedure-violation",
    severity: "error" as const,
    message: (procName: string, reason: string) =>
      `PURE/ELEMENTAL procedure '${procName}' violates purity constraint: ${reason}.`,
  },
  CALL_ARGUMENT_MISMATCH: {
    code: 4090,
    id: "M4090",
    rule: "call-argument-mismatch",
    severity: "error" as const,
    message: (subName: string, expected: number, actual: number) =>
      `Subroutine '${subName}' expects ${expected} argument(s), got ${actual}.`,
  },
  INTENT_OUT_UNASSIGNED: {
    code: 4091,
    id: "M4091",
    rule: "intent-out-unassigned",
    severity: "warning" as const,
    message: (varName: string) => `Dummy argument '${varName}' declared with 'INTENT(OUT)' is never assigned.`,
  },
  OBSOLETE_FEATURE: {
    code: 4092,
    id: "M4092",
    rule: "obsolete-feature",
    severity: "info" as const,
    tags: ["deprecated"] as FortranDiagnosticTag[],
    message: (feature: string) => `Obsolescent or deleted Fortran feature '${feature}' detected.`,
  },
  CALL_ARG_TYPE_MISMATCH: {
    code: 4093,
    id: "M4093",
    rule: "call-arg-type-mismatch",
    severity: "error" as const,
    message: (procName: string, argDesc: string, reason: string) =>
      `Argument mismatch in call to '${procName}' (${argDesc}): ${reason}.`,
  },
  ARRAY_SHAPE_MISMATCH: {
    code: 4094,
    id: "M4094",
    rule: "array-shape-mismatch",
    severity: "error" as const,
    message: (lhsShape: string, rhsShape: string) =>
      `Array shape mismatch: incompatible shapes ${lhsShape} and ${rhsShape}.`,
  },
  UNKNOWN_DERIVED_COMPONENT: {
    code: 4095,
    id: "M4095",
    rule: "unknown-derived-component",
    severity: "error" as const,
    message: (compName: string, typeName: string) =>
      `Component '${compName}' is not a member of derived type '${typeName}'.`,
  },
  INTERFACE_SIGNATURE_MISMATCH: {
    code: 4096,
    id: "M4096",
    rule: "interface-signature-mismatch",
    severity: "error" as const,
    message: (procName: string, reason: string) =>
      `Call to '${procName}' does not match explicit INTERFACE signature: ${reason}.`,
  },
  OBSOLETE_REAL_DO_VAR: {
    code: 4097,
    id: "M4097",
    rule: "obsolete-real-do-var",
    severity: "warning" as const,
    tags: ["deprecated"] as FortranDiagnosticTag[],
    message: (varName: string) => `Deleted F95 feature: DO-loop variable '${varName}' has REAL/DOUBLE PRECISION type.`,
  },
  MISSING_FUNCTION_RESULT: {
    code: 4098,
    id: "M4098",
    rule: "missing-function-result",
    severity: "warning" as const,
    message: (fnName: string, resultName: string) => `Function '${fnName}' never assigns return value '${resultName}'.`,
  },
  KEYWORD_ARG_MISMATCH: {
    code: 4099,
    id: "M4099",
    rule: "keyword-arg-mismatch",
    severity: "error" as const,
    message: (procName: string, reason: string) => `Keyword argument error in call to '${procName}': ${reason}.`,
  },
  GENERIC_INTERFACE_NO_MATCH: {
    code: 4100,
    id: "M4100",
    rule: "generic-interface-no-match",
    severity: "error" as const,
    message: (genericName: string, reason: string) =>
      `No specific procedure in generic interface '${genericName}' matches call: ${reason}.`,
  },
  TYPE_BOUND_PROCEDURE_ERROR: {
    code: 4101,
    id: "M4101",
    rule: "type-bound-procedure-error",
    severity: "error" as const,
    message: (typeName: string, reason: string) => `Type-bound procedure / OOP error for '${typeName}': ${reason}.`,
  },
  BIND_C_INTEROPERABILITY: {
    code: 4102,
    id: "M4102",
    rule: "bind-c-interoperability",
    severity: "warning" as const,
    message: (varName: string, procName: string, reason: string) =>
      `BIND(C) interoperability warning for '${varName}' in '${procName}': ${reason}.`,
  },
  DO_CONCURRENT_SIDE_EFFECT: {
    code: 4103,
    id: "M4103",
    rule: "do-concurrent-side-effect",
    severity: "error" as const,
    message: (reason: string) => `Side effect or image-control construct not allowed in DO CONCURRENT: ${reason}.`,
  },
  COMMON_TYPE_SIZE_MISMATCH: {
    code: 4104,
    id: "M4104",
    rule: "common-type-size-mismatch",
    severity: "warning" as const,
    message: (blockName: string, reason: string) =>
      `COMMON block '/${blockName}/' layout mismatch across program units: ${reason}.`,
  },
};

export type FortranBaseType = "REAL" | "INTEGER" | "LOGICAL" | "CHARACTER" | "COMPLEX" | "DERIVED" | "UNKNOWN";
type BaseType = FortranBaseType;

export interface FortranType {
  base: BaseType;
  derivedName?: string | undefined;
  isPolymorphic?: boolean | undefined;
  byteSize?: number | undefined;
}

export interface FortranDimensionInfo {
  rank: number;
  shape: (number | null)[];
  lowerBounds: (number | null)[];
  upperBounds: (number | null)[];
  isAssumedShape: boolean;
  isAssumedSize: boolean;
}

export interface FortranDerivedField {
  name: string;
  type: FortranType;
  dims: FortranDimensionInfo | null;
}

export interface FortranTypeBoundMethod {
  bindingName: string;
  bindingUpper: string;
  targetName: string;
  targetUpper: string;
  interfaceName?: string | undefined;
  isDeferred: boolean;
  isNoPass: boolean;
  passArg?: string | undefined;
  isNonOverridable: boolean;
  node: SyntaxNode | null;
}

export interface FortranTypeBoundGeneric {
  specUpper: string;
  bindingUppers: string[];
}

export interface FortranDerivedTypeMeta {
  name: string;
  upper: string;
  parentUpper?: string | undefined;
  isAbstract: boolean;
  isBindC: boolean;
  fields: Map<string, FortranDerivedField>;
  methods: Map<string, FortranTypeBoundMethod>;
  generics: Map<string, FortranTypeBoundGeneric>;
}

export interface FortranVarInfo {
  name: string;
  upper: string;
  type: FortranType;
  dims: FortranDimensionInfo | null;
  hasTypeDecl: boolean;
  hasDimensionDecl: boolean;
  isParam: boolean;
  isDummy: boolean;
  intent?: "in" | "out" | "inout" | undefined;
  isSave: boolean;
  isAllocatable: boolean;
  isPointer: boolean;
  isOptional: boolean;
  isValue: boolean;
  isExternal: boolean;
  isHostAssociated: boolean;
  isFromUse: boolean;
  isInitialized: boolean;
  isFixedArray: boolean;
  isFunctionResult: boolean;
  isInCommon: boolean;
  isAssumedLengthChar?: boolean | undefined;
  byteSize?: number | undefined;
  readCount: number;
  writeCount: number;
  declNode: SyntaxNode | null;
}
type VarInfo = FortranVarInfo;

export interface FortranProcSignature {
  kind: "SUBROUTINE" | "FUNCTION";
  name: string;
  upper: string;
  params: string[];
  minArgs: number;
  optionalParams?: Set<string> | undefined;
  intents: Map<string, "in" | "out" | "inout">;
  types: Map<string, FortranType>;
  ranks: Map<string, number>;
  dims: Map<string, FortranDimensionInfo>;
  isPure: boolean;
  isElemental: boolean;
  isBindC?: boolean | undefined;
  fromInterface: boolean;
  returnType: FortranType;
  returnDims: FortranDimensionInfo | null;
  resultVar?: string | undefined;
}
type ProcSignature = FortranProcSignature;

export interface FortranInterfaceGroup {
  name: string;
  upper: string;
  overloads: ProcSignature[];
  procNames: string[];
}

export interface FortranModuleInfo {
  name: string;
  upper: string;
  hasImplicitNone: boolean;
  vars: Map<string, VarInfo>;
  procs: Map<string, ProcSignature>;
  interfaceProcs: Map<string, ProcSignature>;
  genericInterfaces: Map<string, FortranInterfaceGroup>;
  derivedTypes: Map<string, Map<string, FortranDerivedField>>;
  typeMetadata?: Map<string, FortranDerivedTypeMeta> | undefined;
}
type ModuleInfo = FortranModuleInfo;

export interface FormalFortranAnalysisFacts {
  definitelyInitialized?: ReadonlySet<string> | undefined;
  definitelyAssignedOut?: ReadonlySet<string> | undefined;
  unreachableLines?: ReadonlySet<number> | undefined;
  symbolicArrayShapes?: ReadonlyMap<string, readonly string[]> | undefined;
}

export interface LintFortranOptions {
  numRealStates?: number | undefined;
  numIntStates?: number | undefined;
  fixedForm?: boolean | undefined;
  externalModules?: ReadonlyMap<string, FortranModuleInfo> | readonly FortranModuleInfo[] | undefined;
  formalFacts?: FormalFortranAnalysisFacts | undefined;
}

interface UnitScope {
  kind: "PROGRAM" | "MODULE" | "SUBROUTINE" | "FUNCTION" | "SCRIPT" | "BLOCK";
  name: string;
  upper: string;
  isPure: boolean;
  inDoConcurrent: boolean;
  hasImplicitNone: boolean;
  hasWildcardExternalUse: boolean;
  parent: UnitScope | null;
  vars: Map<string, VarInfo>;
  derivedTypes: Map<string, Map<string, FortranDerivedField>>;
  typeMetadata: Map<string, FortranDerivedTypeMeta>;
  activeDoVars: string[];
  usedProcs: Map<string, ProcSignature>;
  interfaceProcs: Map<string, ProcSignature>;
  genericInterfaces: Map<string, FortranInterfaceGroup>;
  dependencies: Map<string, Set<string>>;
  depLocations: Map<string, SyntaxNode>;
  resultVarUpper?: string | undefined;
}

const INTRINSIC_FUNCTIONS = new Map<string, BaseType>([
  ["SQRT", "REAL"],
  ["DSQRT", "REAL"],
  ["CSQRT", "COMPLEX"],
  ["SIN", "REAL"],
  ["DSIN", "REAL"],
  ["COS", "REAL"],
  ["DCOS", "REAL"],
  ["TAN", "REAL"],
  ["DTAN", "REAL"],
  ["ASIN", "REAL"],
  ["DASIN", "REAL"],
  ["ACOS", "REAL"],
  ["DACOS", "REAL"],
  ["ATAN", "REAL"],
  ["DATAN", "REAL"],
  ["ATAN2", "REAL"],
  ["DATAN2", "REAL"],
  ["SINH", "REAL"],
  ["COSH", "REAL"],
  ["TANH", "REAL"],
  ["EXP", "REAL"],
  ["DEXP", "REAL"],
  ["LOG", "REAL"],
  ["DLOG", "REAL"],
  ["LOG10", "REAL"],
  ["DLOG10", "REAL"],
  ["ALOG", "REAL"],
  ["ALOG10", "REAL"],
  ["ABS", "UNKNOWN"],
  ["IABS", "INTEGER"],
  ["DABS", "REAL"],
  ["CABS", "REAL"],
  ["MAX", "UNKNOWN"],
  ["MIN", "UNKNOWN"],
  ["AMAX1", "REAL"],
  ["AMIN1", "REAL"],
  ["MAX0", "INTEGER"],
  ["MIN0", "INTEGER"],
  ["MOD", "UNKNOWN"],
  ["AMOD", "REAL"],
  ["MODULO", "UNKNOWN"],
  ["SIGN", "UNKNOWN"],
  ["ISIGN", "INTEGER"],
  ["DSIGN", "REAL"],
  ["FLOOR", "INTEGER"],
  ["CEILING", "INTEGER"],
  ["NINT", "INTEGER"],
  ["IDNINT", "INTEGER"],
  ["ANINT", "REAL"],
  ["AINT", "REAL"],
  ["REAL", "REAL"],
  ["FLOAT", "REAL"],
  ["SNGL", "REAL"],
  ["DBLE", "REAL"],
  ["INT", "INTEGER"],
  ["IFIX", "INTEGER"],
  ["IDINT", "INTEGER"],
  ["CMPLX", "COMPLEX"],
  ["CONJG", "COMPLEX"],
  ["AIMAG", "REAL"],
  ["SUM", "UNKNOWN"],
  ["PRODUCT", "UNKNOWN"],
  ["MAXVAL", "UNKNOWN"],
  ["MINVAL", "UNKNOWN"],
  ["MAXLOC", "INTEGER"],
  ["MINLOC", "INTEGER"],
  ["COUNT", "INTEGER"],
  ["ANY", "LOGICAL"],
  ["ALL", "LOGICAL"],
  ["SIZE", "INTEGER"],
  ["LBOUND", "INTEGER"],
  ["UBOUND", "INTEGER"],
  ["SHAPE", "INTEGER"],
  ["RESHAPE", "UNKNOWN"],
  ["TRANSPOSE", "UNKNOWN"],
  ["DOT_PRODUCT", "UNKNOWN"],
  ["MATMUL", "UNKNOWN"],
  ["MERGE", "UNKNOWN"],
  ["PACK", "UNKNOWN"],
  ["UNPACK", "UNKNOWN"],
  ["SPREAD", "UNKNOWN"],
  ["ALLOCATED", "LOGICAL"],
  ["ASSOCIATED", "LOGICAL"],
  ["PRESENT", "LOGICAL"],
  ["NULL", "UNKNOWN"],
  ["LEN", "INTEGER"],
  ["LEN_TRIM", "INTEGER"],
  ["TRIM", "CHARACTER"],
  ["ADJUSTL", "CHARACTER"],
  ["ADJUSTR", "CHARACTER"],
  ["INDEX", "INTEGER"],
  ["SCAN", "INTEGER"],
  ["VERIFY", "INTEGER"],
  ["CHAR", "CHARACTER"],
  ["ACHAR", "CHARACTER"],
  ["ICHAR", "INTEGER"],
  ["IACHAR", "INTEGER"],
  ["IAND", "INTEGER"],
  ["IOR", "INTEGER"],
  ["IEOR", "INTEGER"],
  ["NOT", "INTEGER"],
  ["ISHFT", "INTEGER"],
  ["ISHFTC", "INTEGER"],
  ["BTEST", "LOGICAL"],
  ["IBSET", "INTEGER"],
  ["IBCLR", "INTEGER"],
  ["LSHIFT", "INTEGER"],
  ["RSHIFT", "INTEGER"],
  ["HUGE", "UNKNOWN"],
  ["TINY", "UNKNOWN"],
  ["EPSILON", "REAL"],
  ["KIND", "INTEGER"],
  ["SELECTED_REAL_KIND", "INTEGER"],
  ["SELECTED_INT_KIND", "INTEGER"],
  ["TRANSFER", "UNKNOWN"],
  ["LOC", "INTEGER"],
]);

const INTRINSIC_SUBROUTINES = new Set<string>([
  "MOVE_ALLOC",
  "RANDOM_NUMBER",
  "RANDOM_SEED",
  "SYSTEM_CLOCK",
  "CPU_TIME",
  "DATE_AND_TIME",
  "GET_COMMAND_ARGUMENT",
  "COMMAND_ARGUMENT_COUNT",
  "GET_ENVIRONMENT_VARIABLE",
  "EXIT",
  "ABORT",
  "FLUSH",
  // EMTDC built-in blocks
  "HARDLIMIT",
  "LIMITER",
  "LIMIT",
  "REALPOLE",
  "DELAY1",
  "INTGRL",
  "LEADLAG",
  "DIFF",
  "CMPLX_POLAR",
  "SIN_COS",
  "CURRENT_SOURCE",
  "E_BRANCH",
]);

const INQUIRY_INTRINSICS = new Set<string>([
  "ALLOCATED",
  "ASSOCIATED",
  "PRESENT",
  "SIZE",
  "LBOUND",
  "UBOUND",
  "SHAPE",
  "KIND",
  "LEN",
]);

const BUILTIN_ENV_CONSTANTS = new Set<string>([
  "TIME",
  "DELT",
  "FIRSTSTEP",
  "NSTORF",
  "NSTORI",
  "REAL32",
  "REAL64",
  "INT32",
  "INT64",
  "INPUT_UNIT",
  "OUTPUT_UNIT",
  "ERROR_UNIT",
  "C_INT",
  "C_DOUBLE",
  "C_FLOAT",
  "C_CHAR",
  "C_BOOL",
  "C_PTR",
]);

const DOMAIN_FUNCTIONS = new Set<string>([
  "SQRT",
  "DSQRT",
  "LOG",
  "LOG10",
  "ALOG",
  "DLOG",
  "DLOG10",
  "ASIN",
  "DASIN",
  "ACOS",
  "DACOS",
]);

function collapseSpacesNoRegex(s: string): string {
  let out = "";
  let prevSpace = true;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      if (!prevSpace) {
        out += " ";
        prevSpace = true;
      }
    } else {
      out += s[i]!;
      prevSpace = false;
    }
  }
  if (out.endsWith(" ")) out = out.slice(0, -1);
  return out;
}

function parseFortranNumber(raw: string): { value: number; isReal: boolean } | null {
  const s = raw.trim();
  if (!s) return null;
  // Strip optional _kind suffix outside exponent
  let endIdx = s.length;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 95) {
      endIdx = i;
      break;
    }
  }
  let body = "";
  let isReal = false;
  for (let i = 0; i < endIdx; i++) {
    const c = s[i]!;
    if (c === ".") {
      isReal = true;
      body += c;
    } else if (c === "d" || c === "D" || c === "q" || c === "Q" || c === "e" || c === "E") {
      isReal = true;
      body += "e";
    } else {
      body += c;
    }
  }
  if (!body) return null;
  const val = Number(body);
  if (Number.isNaN(val)) return null;
  return { value: val, isReal };
}

const NAMED_KIND_BYTES = new Map<string, number>([
  ["REAL32", 4],
  ["REAL64", 8],
  ["REAL128", 16],
  ["INT8", 1],
  ["INT16", 2],
  ["INT32", 4],
  ["INT64", 8],
  ["C_INT", 4],
  ["C_LONG", 8],
  ["C_LONG_LONG", 8],
  ["C_FLOAT", 4],
  ["C_DOUBLE", 8],
  ["C_CHAR", 1],
  ["C_BOOL", 1],
  ["C_SIZE_T", 8],
]);

function defaultByteSizeForBase(base: BaseType, isDouble: boolean): number | undefined {
  if (base === "REAL") return isDouble ? 8 : 4;
  if (base === "INTEGER") return 4;
  if (base === "LOGICAL") return 4;
  if (base === "COMPLEX") return isDouble ? 16 : 8;
  if (base === "CHARACTER") return 1;
  return undefined;
}

function parseTypeSpecifierNode(typeNode: SyntaxNode | null): FortranType {
  if (!typeNode) return { base: "UNKNOWN" };
  if (typeNode.type === "DerivedTypeSpec") {
    const tName = typeNode.childForFieldName("typeName")?.text.trim().toUpperCase();
    return { base: "DERIVED", derivedName: tName ?? "*" };
  }
  if (typeNode.type === "ClassTypeSpec") {
    const tName = typeNode.childForFieldName("typeName")?.text.trim().toUpperCase();
    return { base: "DERIVED", derivedName: tName ?? "*", isPolymorphic: true };
  }
  const upper = collapseSpacesNoRegex(typeNode.text).toUpperCase();
  if (upper.startsWith("REAL")) return { base: "REAL", byteSize: 4 };
  if (upper.startsWith("DOUBLE")) return { base: "REAL", byteSize: 8 };
  if (upper.startsWith("INTEGER")) return { base: "INTEGER", byteSize: 4 };
  if (upper.startsWith("LOGICAL")) return { base: "LOGICAL", byteSize: 4 };
  if (upper.startsWith("COMPLEX")) return { base: "COMPLEX", byteSize: 8 };
  if (upper.startsWith("CHARACTER")) return { base: "CHARACTER", byteSize: 1 };
  return { base: "UNKNOWN" };
}

function extractIntrinsicSpecDetails(
  children: readonly SyntaxNode[],
  startIdx: number,
  endIdx: number,
  baseType: BaseType,
  isDouble: boolean,
): { byteSize: number | undefined; isAssumedLengthChar: boolean } {
  let byteSize = defaultByteSizeForBase(baseType, isDouble);
  let isAssumedLengthChar = false;

  for (let i = startIdx; i < endIdx; i++) {
    const ch = children[i]!;
    if (ch.type === "*" && i + 1 < endIdx) {
      const next = children[i + 1]!;
      if (next.type === "NUMBER") {
        const n = evalConstantNumber(next);
        if (n !== null && n > 0) byteSize = n;
      } else if (next.type === "(" && i + 2 < endIdx && children[i + 2]!.type === "*") {
        if (baseType === "CHARACTER") {
          isAssumedLengthChar = true;
          byteSize = undefined;
        }
      }
    } else if (ch.type === "KindSelectorItem") {
      const prefix =
        ch.children
          .find((x) => x.type === "KIND_PREFIX")
          ?.text.trim()
          .toUpperCase() ?? "";
      const isLenPrefix = prefix.startsWith("LEN");
      const isKindPrefix = prefix.startsWith("KIND");
      const hasStar = ch.children.some((x) => x.text === "*");
      if (hasStar && baseType === "CHARACTER") {
        isAssumedLengthChar = true;
        byteSize = undefined;
        continue;
      }
      const exprNode = ch.namedChildren.find((x) => x.type === "Expression");
      if (exprNode) {
        let val = evalConstantNumber(exprNode);
        if (val === null) {
          const idN = exprNode.descendantsOfType("IDENTIFIER")[0];
          if (idN) {
            const known = NAMED_KIND_BYTES.get(idN.text.trim().toUpperCase());
            if (known !== undefined) val = known;
          }
        }
        if (val !== null && val > 0) {
          if (baseType === "CHARACTER" && (isLenPrefix || !isKindPrefix)) {
            byteSize = val;
          } else if (baseType === "COMPLEX") {
            byteSize = val * 2;
          } else if (baseType !== "CHARACTER") {
            byteSize = val;
          }
        }
      }
    }
  }

  return { byteSize, isAssumedLengthChar };
}

function unwrapStatement(node: SyntaxNode): SyntaxNode | null {
  if (node.type === "Statement" || node.type === "ProgramUnit") {
    return node.namedChildren.find((c) => c.type !== "NUMBER") ?? node.namedChildren[0] ?? null;
  }
  return node;
}

function getStatementLabelNode(stmtNode: SyntaxNode): SyntaxNode | null {
  if (stmtNode.type !== "Statement") return null;
  const first = stmtNode.children[0];
  return first && first.type === "NUMBER" ? first : null;
}

function isArithmeticType(t: BaseType): boolean {
  return t === "INTEGER" || t === "REAL" || t === "COMPLEX";
}

function formatTypeName(t: FortranType): string {
  if (t.base === "DERIVED" && t.derivedName) {
    return t.isPolymorphic ? `CLASS(${t.derivedName})` : `TYPE(${t.derivedName})`;
  }
  return t.base;
}

function formatShape(shape: readonly (number | null)[]): string {
  if (shape.length === 0) return "scalar";
  return `(${shape.map((d) => (d === null ? ":" : String(d))).join(", ")})`;
}

function evalConstantNumber(node: SyntaxNode | null | undefined): number | null {
  if (!node) return null;
  switch (node.type) {
    case "NUMBER": {
      const parsed = parseFortranNumber(node.text);
      return parsed ? parsed.value : null;
    }
    case "PrimaryExpression": {
      const exprChild = node.childForFieldName("expr");
      if (exprChild) return evalConstantNumber(exprChild);
      for (const c of node.namedChildren) {
        const v = evalConstantNumber(c);
        if (v !== null) return v;
      }
      return null;
    }
    case "Expression":
    case "ArgumentItem":
    case "DataValue":
    case "Target": {
      const inner = node.namedChildren[0];
      return evalConstantNumber(inner);
    }
    case "SubscriptItem": {
      if (node.children.some((c) => c.text === ":")) return null;
      return evalConstantNumber(node.namedChildren[0]);
    }
    case "UnaryExpression": {
      const opNode = node.children.find((c) => c.text === "+" || c.text === "-");
      if (!opNode) return null;
      const val = evalConstantNumber(node.childForFieldName("operand") ?? node.namedChildren[0]);
      if (val === null) return null;
      return opNode.text === "-" ? -val : val;
    }
    case "BinaryExpression": {
      const left = evalConstantNumber(node.childForFieldName("left") ?? node.namedChildren[0]);
      const right = evalConstantNumber(
        node.childForFieldName("right") ?? node.namedChildren[node.namedChildren.length - 1],
      );
      if (left === null || right === null) return null;
      for (const c of node.children) {
        if (c.text === "+") return left + right;
        if (c.text === "-") return left - right;
        if (c.text === "*") return left * right;
        if (c.text === "/") return right === 0 ? null : left / right;
        if (c.type === "POWER_OP") return Math.pow(left, right);
      }
      return null;
    }
    default:
      return null;
  }
}

function splitSubscriptAroundColons(subItem: SyntaxNode): SyntaxNode[][] {
  const parts: SyntaxNode[][] = [[]];
  for (const ch of subItem.children) {
    if (ch.text === ":") {
      parts.push([]);
    } else if (ch.isNamed) {
      parts[parts.length - 1]!.push(ch);
    }
  }
  return parts;
}

function extractDimensionInfo(dimListNode: SyntaxNode | null | undefined): FortranDimensionInfo | null {
  if (!dimListNode) return null;
  const shape: (number | null)[] = [];
  const lowerBounds: (number | null)[] = [];
  const upperBounds: (number | null)[] = [];
  let isAssumedShape = false;
  let isAssumedSize = false;

  for (const item of dimListNode.namedChildren) {
    if (item.type !== "SubscriptItem") continue;
    const hasColon = item.children.some((c) => c.text === ":");
    if (!hasColon) {
      if (item.text.trim() === "*") {
        shape.push(null);
        lowerBounds.push(1);
        upperBounds.push(null);
        isAssumedSize = true;
      } else {
        const hi = evalConstantNumber(item.namedChildren[0]);
        const ext = hi !== null && Number.isInteger(hi) ? hi : null;
        shape.push(ext);
        lowerBounds.push(1);
        upperBounds.push(ext);
      }
    } else {
      const parts = splitSubscriptAroundColons(item);
      const loNode = parts[0]?.[0];
      const hiNode = parts[1]?.[0];
      if (!loNode && !hiNode) {
        shape.push(null);
        lowerBounds.push(null);
        upperBounds.push(null);
        isAssumedShape = true;
      } else if (loNode && !hiNode) {
        const lo = evalConstantNumber(loNode);
        shape.push(null);
        lowerBounds.push(lo !== null && Number.isInteger(lo) ? lo : null);
        upperBounds.push(null);
        isAssumedShape = true;
      } else if (loNode && hiNode) {
        const lo = evalConstantNumber(loNode);
        if (hiNode.text.trim() === "*") {
          shape.push(null);
          lowerBounds.push(lo !== null && Number.isInteger(lo) ? lo : null);
          upperBounds.push(null);
          isAssumedSize = true;
        } else {
          const hi = evalConstantNumber(hiNode);
          const ext =
            lo !== null && hi !== null && Number.isInteger(lo) && Number.isInteger(hi)
              ? Math.max(0, hi - lo + 1)
              : null;
          shape.push(ext);
          lowerBounds.push(lo !== null && Number.isInteger(lo) ? lo : null);
          upperBounds.push(hi !== null && Number.isInteger(hi) ? hi : null);
        }
      } else if (!loNode && hiNode) {
        const hi = evalConstantNumber(hiNode);
        const ext = hi !== null && Number.isInteger(hi) ? Math.max(0, hi) : null;
        shape.push(ext);
        lowerBounds.push(1);
        upperBounds.push(hi !== null && Number.isInteger(hi) ? hi : null);
      }
    }
  }

  if (shape.length === 0) return null;
  return {
    rank: shape.length,
    shape,
    lowerBounds,
    upperBounds,
    isAssumedShape,
    isAssumedSize,
  };
}

function extractUnitEndNameNode(unitNode: SyntaxNode): { endNode: SyntaxNode | null; endNameNode: SyntaxNode | null } {
  for (const child of unitNode.children) {
    if (
      child.type === "END_PROGRAM" ||
      child.type === "END_SUBROUTINE" ||
      child.type === "END_FUNCTION" ||
      child.type === "END_MODULE" ||
      child.type === "END_SUBMODULE" ||
      child.type === "END_PROCEDURE"
    ) {
      const idNode = child.children.find((c) => c.type === "IDENTIFIER") ?? null;
      return { endNode: child, endNameNode: idNode };
    }
  }
  return { endNode: null, endNameNode: null };
}

function extractDeclarationAttributes(declStmt: SyntaxNode): {
  varType: FortranType;
  intent?: "in" | "out" | "inout" | undefined;
  isParam: boolean;
  isSave: boolean;
  isAllocatable: boolean;
  isOptional: boolean;
  isValue: boolean;
  isPointer: boolean;
  isExternal: boolean;
  isBindC: boolean;
  isAssumedLengthChar: boolean;
  hasDimAttr: boolean;
  dimListNodes: SyntaxNode[];
  attrDimInfo: FortranDimensionInfo | null;
} {
  let varType: FortranType = { base: "UNKNOWN" };
  let intent: "in" | "out" | "inout" | undefined;
  let isParam = false;
  let isSave = false;
  let isAllocatable = false;
  let isOptional = false;
  let isValue = false;
  let isPointer = false;
  let isExternal = false;
  let isBindC = false;
  let isAssumedLengthChar = false;
  let hasDimAttr = false;
  const dimListNodes: SyntaxNode[] = [];
  let attrDimInfo: FortranDimensionInfo | null = null;

  const ch = declStmt.children;
  let typeSpecEnd = ch.length;
  for (let i = 0; i < ch.length; i++) {
    const t = ch[i]!.type;
    if (t === "AttributeSpec" || t === "::" || t === "DeclaratorList") {
      typeSpecEnd = i;
      break;
    }
  }

  for (let i = 0; i < ch.length; i++) {
    const c = ch[i]!;
    if (c.type === "TYPE_SPECIFIER" || c.type === "DerivedTypeSpec" || c.type === "ClassTypeSpec") {
      varType = parseTypeSpecifierNode(c);
      if (c.type === "TYPE_SPECIFIER") {
        const isDouble = collapseSpacesNoRegex(c.text).toUpperCase().startsWith("DOUBLE");
        const details = extractIntrinsicSpecDetails(ch, i + 1, typeSpecEnd, varType.base, isDouble);
        varType.byteSize = details.byteSize;
        isAssumedLengthChar = details.isAssumedLengthChar;
      }
    } else if (c.type === "AttributeSpec") {
      for (const ac of c.children) {
        if (ac.type === "INTENT_SPEC") {
          const normIntent = collapseSpacesNoRegex(ac.text).toUpperCase();
          if (normIntent === "IN OUT" || normIntent === "INOUT") intent = "inout";
          else if (normIntent === "OUT") intent = "out";
          else if (normIntent === "IN") intent = "in";
        } else if (ac.type === "PARAMETER_KEYWORD") {
          isParam = true;
        } else if (ac.type === "SAVE_KEYWORD") {
          isSave = true;
        } else if (ac.type === "ALLOCATABLE_KEYWORD") {
          isAllocatable = true;
        } else if (ac.type === "OPTIONAL_KEYWORD") {
          isOptional = true;
        } else if (ac.type === "VALUE_KEYWORD") {
          isValue = true;
        } else if (ac.type === "POINTER_KEYWORD") {
          isPointer = true;
        } else if (ac.type === "EXTERNAL_KEYWORD") {
          isExternal = true;
        } else if (ac.type === "BindCSpec") {
          isBindC = true;
        } else if (ac.type === "DIMENSION_KEYWORD") {
          hasDimAttr = true;
        } else if (ac.type === "DimensionList") {
          hasDimAttr = true;
          dimListNodes.push(ac);
          attrDimInfo = extractDimensionInfo(ac);
        }
      }
    }
  }

  return {
    varType,
    intent,
    isParam,
    isSave,
    isAllocatable,
    isOptional,
    isValue,
    isPointer,
    isExternal,
    isBindC,
    isAssumedLengthChar,
    hasDimAttr,
    dimListNodes,
    attrDimInfo,
  };
}

function getDeclaratorCharLength(
  decl: SyntaxNode,
  baseType: FortranType,
): { byteSize: number | undefined; isAssumedLengthChar: boolean } {
  let byteSize = baseType.byteSize;
  let isAssumedLengthChar = false;
  const ch = decl.children;
  for (let i = 0; i < ch.length; i++) {
    if (ch[i]!.type === "*" && i + 1 < ch.length) {
      const next = ch[i + 1]!;
      if (next.type === "NUMBER") {
        const n = evalConstantNumber(next);
        if (n !== null && n > 0) byteSize = n;
      } else if (next.type === "(" && i + 2 < ch.length && ch[i + 2]!.type === "*") {
        if (baseType.base === "CHARACTER") {
          isAssumedLengthChar = true;
          byteSize = undefined;
        }
      }
      break;
    }
  }
  return { byteSize, isAssumedLengthChar };
}

function getHeaderPrefixes(unitNode: SyntaxNode): {
  isPure: boolean;
  isElemental: boolean;
  isBindC: boolean;
  returnType: FortranType;
} {
  let isPure = false;
  let isElemental = false;
  let isBindC = false;
  let returnType: FortranType = { base: "UNKNOWN" };
  for (const c of unitNode.children) {
    if (c.type === "ProcedurePrefix") {
      const upper = c.text.trim().toUpperCase();
      if (upper === "PURE") isPure = true;
      else if (upper === "ELEMENTAL") {
        isPure = true;
        isElemental = true;
      }
    } else if (c.type === "BindCSpec") {
      isBindC = true;
    } else if (c.type === "FunctionReturnType") {
      const inner = c.namedChildren.find(
        (n) => n.type === "TYPE_SPECIFIER" || n.type === "DerivedTypeSpec" || n.type === "ClassTypeSpec",
      );
      returnType = parseTypeSpecifierNode(inner ?? c);
      if (inner && inner.type === "TYPE_SPECIFIER") {
        const isDouble = collapseSpacesNoRegex(inner.text).toUpperCase().startsWith("DOUBLE");
        const idx = c.children.indexOf(inner);
        const details = extractIntrinsicSpecDetails(c.children, idx + 1, c.children.length, returnType.base, isDouble);
        returnType.byteSize = details.byteSize;
      }
    }
  }
  return { isPure, isElemental, isBindC, returnType };
}

function extractResultVarNode(unitNode: SyntaxNode): SyntaxNode | null {
  const ch = unitNode.children;
  for (let i = 0; i < ch.length; i++) {
    if (ch[i]!.type === "RESULT_KEYWORD") {
      for (let j = i + 1; j < ch.length && j <= i + 3; j++) {
        if (ch[j]!.type === "IDENTIFIER") return ch[j]!;
      }
    }
  }
  const byField = unitNode.childForFieldName("resultVar");
  return byField && byField.type === "IDENTIFIER" ? byField : null;
}

function normalizeOperatorToken(rawOp: string): string {
  const u = rawOp.trim().toUpperCase();
  switch (u) {
    case ".EQ.":
    case "==":
      return "==";
    case ".NE.":
    case "/=":
    case "!=":
      return "/=";
    case ".LT.":
    case "<":
      return "<";
    case ".LE.":
    case "<=":
      return "<=";
    case ".GT.":
    case ">":
      return ">";
    case ".GE.":
    case ">=":
      return ">=";
    case ".AND.":
    case "&&":
      return ".AND.";
    case ".OR.":
    case "||":
      return ".OR.";
    case ".NOT.":
    case "!":
      return ".NOT.";
    default:
      return u;
  }
}

function formatGenericSpecName(specNode: SyntaxNode | null | undefined): string | undefined {
  if (!specNode) return undefined;
  if (specNode.type === "IDENTIFIER") return specNode.text.trim().toUpperCase();
  if (specNode.type === "InterfaceGenericSpec") {
    if (specNode.children.some((c) => c.type === "ASSIGNMENT_KEYWORD")) {
      return "ASSIGNMENT(=)";
    }
    if (specNode.children.some((c) => c.type === "OPERATOR_KEYWORD")) {
      const lp = specNode.children.findIndex((c) => c.text === "(");
      const rp = specNode.children.findIndex((c) => c.text === ")");
      if (lp >= 0 && rp > lp + 1) {
        const opTok = specNode.children
          .slice(lp + 1, rp)
          .map((c) => c.text)
          .join("");
        return `OPERATOR(${normalizeOperatorToken(opTok)})`;
      }
    }
  }
  return undefined;
}

function collectProcedureSignature(unitNode: SyntaxNode, fromInterface = false): ProcSignature | null {
  const kind =
    unitNode.type === "SubroutineDeclaration"
      ? "SUBROUTINE"
      : unitNode.type === "FunctionDeclaration"
        ? "FUNCTION"
        : null;
  if (!kind) return null;
  const fieldNameNode = unitNode.childForFieldName("name");
  const nameNode =
    (fieldNameNode && fieldNameNode.type === "IDENTIFIER" ? fieldNameNode : null) ??
    unitNode.children.find((c) => c.type === "IDENTIFIER");
  if (!nameNode) return null;
  const name = nameNode.text.trim();
  const upper = name.toUpperCase();
  const paramListNode =
    unitNode.namedChildren.find((c) => c.type === "ParameterList") ?? unitNode.childForFieldName("parameters");
  const params: string[] = [];
  if (paramListNode) {
    for (const p of paramListNode.children) {
      if (p.type === "IDENTIFIER") params.push(p.text.trim().toUpperCase());
    }
  }
  const resultNode = extractResultVarNode(unitNode);
  const resultVar = resultNode ? resultNode.text.trim().toUpperCase() : undefined;
  const { isPure, isElemental, isBindC, returnType: headerRetType } = getHeaderPrefixes(unitNode);
  let returnType = headerRetType;
  let returnDims: FortranDimensionInfo | null = null;

  const intents = new Map<string, "in" | "out" | "inout">();
  const types = new Map<string, FortranType>();
  const ranks = new Map<string, number>();
  const dims = new Map<string, FortranDimensionInfo>();
  const optionalParams = new Set<string>();

  for (const child of unitNode.namedChildren) {
    const stmt = unwrapStatement(child);
    if (!stmt) continue;
    if (stmt.type === "DeclarationStatement") {
      const attrs = extractDeclarationAttributes(stmt);
      const declList =
        stmt.childForFieldName("declarators") ?? stmt.namedChildren.find((c) => c.type === "DeclaratorList");
      if (!declList) continue;
      for (const decl of declList.namedChildren) {
        if (decl.type !== "Declarator") continue;
        const idNode = decl.childForFieldName("name") ?? decl.children.find((c) => c.type === "IDENTIFIER");
        if (!idNode) continue;
        const vUpper = idNode.text.trim().toUpperCase();
        const declLen = getDeclaratorCharLength(decl, attrs.varType);
        const varTypeCopy: FortranType = { ...attrs.varType, byteSize: declLen.byteSize };
        types.set(vUpper, varTypeCopy);
        if (attrs.intent) intents.set(vUpper, attrs.intent);
        if (attrs.isOptional) optionalParams.add(vUpper);
        const declDimInfo = extractDimensionInfo(decl.childForFieldName("dimensions")) ?? attrs.attrDimInfo;
        if (declDimInfo) {
          dims.set(vUpper, declDimInfo);
          ranks.set(vUpper, declDimInfo.rank);
        } else if (!ranks.has(vUpper)) {
          ranks.set(vUpper, 0);
        }
        if (kind === "FUNCTION" && vUpper === (resultVar ?? upper)) {
          returnType = varTypeCopy;
          if (declDimInfo) returnDims = declDimInfo;
        }
      }
    } else if (stmt.type === "DimensionStatement") {
      const declList = stmt.namedChildren.find((c) => c.type === "DeclaratorList");
      for (const decl of declList?.namedChildren ?? []) {
        if (decl.type !== "Declarator") continue;
        const idNode = decl.childForFieldName("name") ?? decl.children.find((c) => c.type === "IDENTIFIER");
        if (!idNode) continue;
        const vUpper = idNode.text.trim().toUpperCase();
        const declDimInfo = extractDimensionInfo(decl.childForFieldName("dimensions"));
        if (declDimInfo) {
          dims.set(vUpper, declDimInfo);
          ranks.set(vUpper, declDimInfo.rank);
          if (kind === "FUNCTION" && vUpper === (resultVar ?? upper)) {
            returnDims = declDimInfo;
          }
        }
      }
    }
  }

  let minArgs = 0;
  for (const p of params) {
    if (!optionalParams.has(p)) minArgs++;
  }

  return {
    kind,
    name,
    upper,
    params,
    minArgs,
    optionalParams,
    intents,
    types,
    ranks,
    dims,
    isPure,
    isElemental,
    isBindC,
    fromInterface,
    returnType,
    returnDims,
    resultVar,
  };
}

function collectTypeDeclaration(
  typeDeclNode: SyntaxNode,
  lookupParentMeta: (upper: string) => FortranDerivedTypeMeta | undefined,
  lookupParentFields?: (upper: string) => Map<string, FortranDerivedField> | undefined,
): FortranDerivedTypeMeta | null {
  const tNameNode =
    typeDeclNode.childForFieldName("name") ?? typeDeclNode.children.find((c) => c.type === "IDENTIFIER");
  if (!tNameNode) return null;
  const tName = tNameNode.text.trim();
  const tUpper = tName.toUpperCase();
  const fields = new Map<string, FortranDerivedField>();
  const methods = new Map<string, FortranTypeBoundMethod>();
  const generics = new Map<string, FortranTypeBoundGeneric>();
  let parentUpper: string | undefined;
  let isAbstract = false;
  let isBindC = false;

  // Check TypeAttribute (EXTENDS, ABSTRACT, BIND(C))
  for (const c of typeDeclNode.children) {
    if (c.type !== "TypeAttribute") continue;
    if (c.children.some((ac) => ac.type === "ABSTRACT_KEYWORD")) {
      isAbstract = true;
    }
    if (c.children.some((ac) => ac.type === "BindCSpec")) {
      isBindC = true;
    }
    if (c.children.some((ac) => ac.type === "EXTENDS_KEYWORD")) {
      const parentId = c.children.find((ac) => ac.type === "IDENTIFIER");
      if (parentId) {
        parentUpper = parentId.text.trim().toUpperCase();
        const parentMeta = lookupParentMeta(parentUpper);
        if (parentMeta) {
          for (const [fKey, fVal] of parentMeta.fields.entries()) {
            fields.set(fKey, fVal);
          }
          for (const [mKey, mVal] of parentMeta.methods.entries()) {
            methods.set(mKey, mVal);
          }
          for (const [gKey, gVal] of parentMeta.generics.entries()) {
            generics.set(gKey, { specUpper: gVal.specUpper, bindingUppers: [...gVal.bindingUppers] });
          }
        } else if (lookupParentFields) {
          const parentFields = lookupParentFields(parentUpper);
          if (parentFields) {
            for (const [fKey, fVal] of parentFields.entries()) {
              fields.set(fKey, fVal);
            }
          }
        }
      }
    }
  }

  for (const tc of typeDeclNode.namedChildren) {
    if (tc.type === "TypeBoundMember") {
      const inner = tc.namedChildren[0];
      if (!inner) continue;
      if (inner.type === "TypeBoundProcedureStatement") {
        const ifaceNode = inner.childForFieldName("interfaceName");
        const interfaceName = ifaceNode?.text.trim().toUpperCase();
        let isDeferred = false;
        let isNoPass = false;
        let isNonOverridable = false;
        let passArg: string | undefined;
        for (const attr of inner.namedChildren) {
          if (attr.type !== "TypeBoundBindingAttr") continue;
          if (attr.children.some((x) => x.type === "DEFERRED_KEYWORD")) isDeferred = true;
          if (attr.children.some((x) => x.type === "NOPASS_KEYWORD")) isNoPass = true;
          if (attr.children.some((x) => x.type === "NON_OVERRIDABLE_KEYWORD")) isNonOverridable = true;
          if (attr.children.some((x) => x.type === "PASS_KEYWORD")) {
            const passId = attr.children.find((x) => x.type === "IDENTIFIER");
            if (passId) passArg = passId.text.trim().toUpperCase();
          }
        }
        for (const binding of inner.namedChildren) {
          if (binding.type !== "TypeBoundBinding") continue;
          const bNode = binding.childForFieldName("binding");
          if (!bNode) continue;
          const bName = bNode.text.trim();
          const bUpper = bName.toUpperCase();
          const tNode = binding.childForFieldName("target");
          const tNameResolved = tNode ? tNode.text.trim() : isDeferred && interfaceName ? interfaceName : bName;
          methods.set(bUpper, {
            bindingName: bName,
            bindingUpper: bUpper,
            targetName: tNameResolved,
            targetUpper: tNameResolved.toUpperCase(),
            interfaceName,
            isDeferred,
            isNoPass,
            passArg,
            isNonOverridable,
            node: binding,
          });
        }
      } else if (inner.type === "TypeBoundGenericStatement") {
        const specNode = inner.childForFieldName("genericSpec");
        const specUpper = formatGenericSpecName(specNode);
        if (specUpper) {
          const idList = inner.namedChildren.find((x) => x.type === "IdentifierList");
          const bindingUppers: string[] = [];
          for (const idN of idList?.children ?? []) {
            if (idN.type === "IDENTIFIER") bindingUppers.push(idN.text.trim().toUpperCase());
          }
          const existing = generics.get(specUpper);
          if (existing) {
            existing.bindingUppers.push(...bindingUppers);
          } else {
            generics.set(specUpper, { specUpper, bindingUppers });
          }
        }
      }
      continue;
    }

    const ts = unwrapStatement(tc);
    if (!ts) continue;
    if (ts.type === "DeclarationStatement" || ts.type === "ProcedureDeclarationStatement") {
      const attrs = ts.type === "DeclarationStatement" ? extractDeclarationAttributes(ts) : null;
      const varType: FortranType = attrs ? attrs.varType : { base: "UNKNOWN" };
      const attrDimInfo = attrs ? attrs.attrDimInfo : null;
      const dl = ts.childForFieldName("declarators") ?? ts.namedChildren.find((c) => c.type === "DeclaratorList");
      for (const d of dl?.namedChildren ?? []) {
        if (d.type !== "Declarator") continue;
        const idN = d.childForFieldName("name") ?? d.children.find((c) => c.type === "IDENTIFIER");
        if (!idN) continue;
        const fName = idN.text.trim();
        const fDims = extractDimensionInfo(d.childForFieldName("dimensions")) ?? attrDimInfo;
        const declLen = getDeclaratorCharLength(d, varType);
        fields.set(fName.toUpperCase(), {
          name: fName,
          type: { ...varType, byteSize: declLen.byteSize },
          dims: fDims,
        });
      }
    } else if (ts.type === "DimensionStatement") {
      const dl = ts.namedChildren.find((c) => c.type === "DeclaratorList");
      for (const d of dl?.namedChildren ?? []) {
        if (d.type !== "Declarator") continue;
        const idN = d.childForFieldName("name") ?? d.children.find((c) => c.type === "IDENTIFIER");
        if (!idN) continue;
        const fUpper = idN.text.trim().toUpperCase();
        const fDims = extractDimensionInfo(d.childForFieldName("dimensions"));
        const existing = fields.get(fUpper);
        if (existing) {
          existing.dims = fDims;
        } else {
          fields.set(fUpper, { name: idN.text.trim(), type: { base: "UNKNOWN" }, dims: fDims });
        }
      }
    }
  }

  return { name: tName, upper: tUpper, parentUpper, isAbstract, isBindC, fields, methods, generics };
}

function collectInterfaceBlock(
  ifaceNode: SyntaxNode,
  interfaceProcs: Map<string, ProcSignature>,
  genericInterfaces: Map<string, FortranInterfaceGroup>,
): void {
  const nameNode = ifaceNode.childForFieldName("name");
  const formattedSpec = formatGenericSpecName(nameNode);
  const ifaceName = nameNode
    ? (formattedSpec ?? (nameNode.type === "IDENTIFIER" ? nameNode.text.trim() : undefined))
    : undefined;
  const ifaceUpper = ifaceName ? ifaceName.toUpperCase() : undefined;

  const overloads: ProcSignature[] = [];
  const procNames: string[] = [];

  for (const c of ifaceNode.namedChildren) {
    const inner = unwrapStatement(c);
    if (!inner) continue;
    if (inner.type === "SubroutineDeclaration" || inner.type === "FunctionDeclaration") {
      const sig = collectProcedureSignature(inner, true);
      if (sig) {
        interfaceProcs.set(sig.upper, sig);
        overloads.push(sig);
      }
    } else if (inner.type === "ModuleProcedureStatement") {
      const idList = inner.namedChildren.find((n) => n.type === "IdentifierList");
      for (const idNode of idList?.children ?? []) {
        if (idNode.type === "IDENTIFIER") {
          procNames.push(idNode.text.trim().toUpperCase());
        }
      }
    }
  }

  if (ifaceName && ifaceUpper) {
    const existing = genericInterfaces.get(ifaceUpper);
    if (existing) {
      existing.overloads.push(...overloads);
      existing.procNames.push(...procNames);
    } else {
      genericInterfaces.set(ifaceUpper, {
        name: ifaceName,
        upper: ifaceUpper,
        overloads,
        procNames,
      });
    }
  }
}

function collectModuleInfo(modNode: SyntaxNode): ModuleInfo | null {
  const nameNode = modNode.childForFieldName("name") ?? modNode.children.find((c) => c.type === "IDENTIFIER");
  if (!nameNode) return null;
  const name = nameNode.text.trim();
  const upper = name.toUpperCase();
  let hasImplicitNone = false;
  const vars = new Map<string, VarInfo>();
  const procs = new Map<string, ProcSignature>();
  const interfaceProcs = new Map<string, ProcSignature>();
  const genericInterfaces = new Map<string, FortranInterfaceGroup>();
  const derivedTypes = new Map<string, Map<string, FortranDerivedField>>();
  const typeMetadata = new Map<string, FortranDerivedTypeMeta>();

  for (const child of modNode.namedChildren) {
    const inner = unwrapStatement(child);
    if (!inner) continue;
    if (inner.type === "SubroutineDeclaration" || inner.type === "FunctionDeclaration") {
      const sig = collectProcedureSignature(inner, false);
      if (sig) procs.set(sig.upper, sig);
    } else if (inner.type === "InterfaceBlock") {
      collectInterfaceBlock(inner, interfaceProcs, genericInterfaces);
    } else if (inner.type === "ImplicitStatement") {
      if (inner.children.some((c) => c.type === "NONE_KEYWORD")) {
        hasImplicitNone = true;
      }
    } else if (inner.type === "TypeDeclaration") {
      const dt = collectTypeDeclaration(
        inner,
        (u) => typeMetadata.get(u),
        (u) => derivedTypes.get(u),
      );
      if (dt) {
        derivedTypes.set(dt.upper, dt.fields);
        typeMetadata.set(dt.upper, dt);
      }
    } else if (inner.type === "DeclarationStatement") {
      const attrs = extractDeclarationAttributes(inner);
      const dl = inner.childForFieldName("declarators") ?? inner.namedChildren.find((c) => c.type === "DeclaratorList");
      for (const d of dl?.namedChildren ?? []) {
        if (d.type !== "Declarator") continue;
        const idNode = d.childForFieldName("name") ?? d.children.find((c) => c.type === "IDENTIFIER");
        if (!idNode) continue;
        const vName = idNode.text.trim();
        const vUpper = vName.toUpperCase();
        const declDims = extractDimensionInfo(d.childForFieldName("dimensions")) ?? attrs.attrDimInfo;
        const declLen = getDeclaratorCharLength(d, attrs.varType);
        vars.set(vUpper, {
          name: vName,
          upper: vUpper,
          type: { ...attrs.varType, byteSize: declLen.byteSize },
          dims: declDims,
          hasTypeDecl: true,
          hasDimensionDecl: attrs.hasDimAttr || Boolean(declDims),
          isParam: attrs.isParam,
          isDummy: false,
          isSave: attrs.isSave,
          isAllocatable: attrs.isAllocatable,
          isPointer: attrs.isPointer,
          isOptional: attrs.isOptional,
          isValue: attrs.isValue,
          isExternal: attrs.isExternal,
          isHostAssociated: false,
          isFromUse: true,
          isInitialized: true,
          isFixedArray: Boolean(declDims && !declDims.isAssumedShape && !attrs.isAllocatable),
          isFunctionResult: false,
          isInCommon: false,
          isAssumedLengthChar: attrs.isAssumedLengthChar || declLen.isAssumedLengthChar,
          byteSize: declLen.byteSize,
          readCount: 0,
          writeCount: 0,
          declNode: null,
        });
      }
    } else if (inner.type === "DimensionStatement") {
      const dl = inner.namedChildren.find((c) => c.type === "DeclaratorList");
      for (const d of dl?.namedChildren ?? []) {
        if (d.type !== "Declarator") continue;
        const idNode = d.childForFieldName("name") ?? d.children.find((c) => c.type === "IDENTIFIER");
        if (!idNode) continue;
        const vName = idNode.text.trim();
        const vUpper = vName.toUpperCase();
        const declDims = extractDimensionInfo(d.childForFieldName("dimensions"));
        const existing = vars.get(vUpper);
        if (existing) {
          existing.dims = declDims;
          existing.hasDimensionDecl = true;
          existing.isFixedArray = Boolean(declDims && !declDims.isAssumedShape);
        } else {
          vars.set(vUpper, {
            ...createVarInfo(vName, null),
            dims: declDims,
            hasDimensionDecl: true,
            isFromUse: true,
            isInitialized: true,
            isFixedArray: Boolean(declDims && !declDims.isAssumedShape),
          });
        }
      }
    } else if (inner.type === "ParameterStatement") {
      const assignList = inner.childForFieldName("assignments");
      for (const pa of assignList?.namedChildren ?? []) {
        const idNode = pa.childForFieldName("name") ?? pa.children.find((c) => c.type === "IDENTIFIER");
        if (!idNode) continue;
        const vName = idNode.text.trim();
        const vUpper = vName.toUpperCase();
        const existing = vars.get(vUpper);
        if (existing) {
          existing.isParam = true;
          existing.isInitialized = true;
        } else {
          vars.set(vUpper, {
            ...createVarInfo(vName, null),
            isParam: true,
            isFromUse: true,
            isInitialized: true,
          });
        }
      }
    }
  }

  return { name, upper, hasImplicitNone, vars, procs, interfaceProcs, genericInterfaces, derivedTypes, typeMetadata };
}

/**
 * Extracts all Fortran MODULE symbol tables (variables, derived types, procedures,
 * and interfaces) from a Fortran source file using the native WASM GLR parser (zero regex).
 */
export function extractFortranModuleSymbols(
  source: string,
  options?: NormalizeFortranOptions,
): Map<string, FortranModuleInfo> {
  const result = new Map<string, FortranModuleInfo>();
  const norm = normalizeFortranSource(source, options);
  const parser = getOrLoadLanguageWasmParser("fortran", import.meta.url, createWasmParserSync);
  const tree = parser.parse(norm.code);
  const root = tree?.rootNode as SyntaxNode | undefined;
  if (!root) return result;

  for (const child of root.namedChildren) {
    const inner = unwrapStatement(child);
    if (inner && inner.type === "ModuleDeclaration") {
      const modInfo = collectModuleInfo(inner);
      if (modInfo) {
        result.set(modInfo.upper, modInfo);
      }
    }
  }
  return result;
}

function createVarInfo(name: string, declNode: SyntaxNode | null): VarInfo {
  return {
    name,
    upper: name.toUpperCase(),
    type: { base: "UNKNOWN" },
    dims: null,
    hasTypeDecl: false,
    hasDimensionDecl: false,
    isParam: false,
    isDummy: false,
    isSave: false,
    isAllocatable: false,
    isPointer: false,
    isOptional: false,
    isValue: false,
    isExternal: false,
    isHostAssociated: false,
    isFromUse: false,
    isInitialized: false,
    isFixedArray: false,
    isFunctionResult: false,
    isInCommon: false,
    readCount: 0,
    writeCount: 0,
    declNode,
  };
}

function lookupVarWithOwner(scope: UnitScope, upper: string): { info: VarInfo; isHost: boolean } | undefined {
  let cur: UnitScope | null = scope;
  let isHost = false;
  while (cur) {
    const v = cur.vars.get(upper);
    if (v) return { info: v, isHost };
    cur = cur.parent;
    isHost = true;
  }
  return undefined;
}

function lookupVar(scope: UnitScope, upper: string): VarInfo | undefined {
  return lookupVarWithOwner(scope, upper)?.info;
}

function lookupProc(
  scope: UnitScope,
  upper: string,
  globalProcs: Map<string, ProcSignature>,
): ProcSignature | undefined {
  let cur: UnitScope | null = scope;
  while (cur) {
    const ip = cur.interfaceProcs.get(upper);
    if (ip) return ip;
    const p = cur.usedProcs.get(upper);
    if (p) return p;
    cur = cur.parent;
  }
  return globalProcs.get(upper);
}

function lookupGenericInterface(
  scope: UnitScope,
  upper: string,
  globalGenerics: Map<string, FortranInterfaceGroup>,
): FortranInterfaceGroup | undefined {
  let cur: UnitScope | null = scope;
  while (cur) {
    const g = cur.genericInterfaces.get(upper);
    if (g) return g;
    cur = cur.parent;
  }
  return globalGenerics.get(upper);
}

function lookupDerivedType(scope: UnitScope, upper: string): Map<string, FortranDerivedField> | undefined {
  let cur: UnitScope | null = scope;
  while (cur) {
    const dt = cur.derivedTypes.get(upper);
    if (dt) return dt;
    cur = cur.parent;
  }
  return undefined;
}

function lookupTypeMeta(scope: UnitScope, upper: string): FortranDerivedTypeMeta | undefined {
  let cur: UnitScope | null = scope;
  while (cur) {
    const tm = cur.typeMetadata.get(upper);
    if (tm) return tm;
    cur = cur.parent;
  }
  return undefined;
}

function isSubtypeOf(childUpper: string, baseUpper: string, scope: UnitScope): boolean {
  if (baseUpper === "*" || childUpper === baseUpper) return true;
  let cur: string | undefined = childUpper;
  for (let hop = 0; hop < 32 && cur; hop++) {
    if (cur === baseUpper) return true;
    cur = lookupTypeMeta(scope, cur)?.parentUpper;
  }
  return false;
}

function typesCompatibleForAssignment(lhs: FortranType, rhs: FortranType, scope?: UnitScope): boolean {
  if (lhs.base === "UNKNOWN" || rhs.base === "UNKNOWN") return true;
  if (isArithmeticType(lhs.base) && isArithmeticType(rhs.base)) return true;
  if (lhs.base === "DERIVED" && rhs.base === "DERIVED") {
    if (!lhs.derivedName || !rhs.derivedName || lhs.derivedName === "*") return true;
    if (lhs.derivedName === rhs.derivedName) return true;
    if (lhs.isPolymorphic && scope) {
      return isSubtypeOf(rhs.derivedName, lhs.derivedName, scope);
    }
    return false;
  }
  if (lhs.base === "DERIVED" && lhs.isPolymorphic && lhs.derivedName === "*") return true;
  return lhs.base === rhs.base;
}

function typesMatchForArg(actual: FortranType, formal: FortranType, scope?: UnitScope): boolean {
  if (actual.base === "UNKNOWN" || formal.base === "UNKNOWN") return true;
  if (formal.base === "DERIVED" && formal.isPolymorphic && formal.derivedName === "*") return true;
  if (actual.base === "DERIVED" && formal.base === "DERIVED") {
    if (!actual.derivedName || !formal.derivedName) return true;
    if (actual.derivedName === formal.derivedName) return true;
    if (formal.isPolymorphic && scope) {
      return isSubtypeOf(actual.derivedName, formal.derivedName, scope);
    }
    return false;
  }
  return actual.base === formal.base;
}

function isErrorBlockOpener(errNode: SyntaxNode): string | null {
  const ch = errNode.children;
  for (let i = 0; i < ch.length; i++) {
    const t = ch[i]!.type;
    if (t === "SUBROUTINE_KEYWORD") return "SUBROUTINE";
    if (t === "FUNCTION_KEYWORD") return "FUNCTION";
    if (t === "MODULE_KEYWORD") return "MODULE";
    if (t === "SUBMODULE_KEYWORD") return "SUBMODULE";
    if (t === "PROGRAM_KEYWORD") return "PROGRAM";
    if (t === "DO_KEYWORD") return "DO";
    if (t === "SELECT_CASE_KW") return "SELECT CASE";
    if (t === "SELECT_TYPE_KW") return "SELECT TYPE";
    if (t === "BLOCK_KEYWORD") return "BLOCK";
    if (t === "ASSOCIATE_KEYWORD") return "ASSOCIATE";
    if (t === "INTERFACE_KEYWORD") return "INTERFACE";
    if (t === "FORALL_KEYWORD") return "FORALL";
    if (t === "WHERE_KEYWORD") return "WHERE";
    if (t === "IF_KEYWORD") {
      if (ch.some((x) => x.type === "THEN_KEYWORD")) return "IF";
    }
    if (t === "END_IF") return "END IF";
    if (t === "END_DO") return "END DO";
    if (t === "END_SELECT") return "END SELECT";
    if (t === "END_WHERE") return "END WHERE";
    if (t === "END_FORALL") return "END FORALL";
    if (t === "END_BLOCK") return "END BLOCK";
    if (t === "END_ASSOCIATE") return "END ASSOCIATE";
    if (t === "END_INTERFACE") return "END INTERFACE";
    if (t === "END_TYPE") return "END TYPE";
    if (t === "END_SUBROUTINE_KW" || t === "END_SUBROUTINE") return "END SUBROUTINE";
    if (t === "END_FUNCTION_KW" || t === "END_FUNCTION") return "END FUNCTION";
    if (t === "END_MODULE_KW" || t === "END_MODULE") return "END MODULE";
    if (t === "END_SUBMODULE_KW" || t === "END_SUBMODULE") return "END SUBMODULE";
    if (t === "END_PROCEDURE_KW" || t === "END_PROCEDURE") return "END PROCEDURE";
    if (t === "END_PROGRAM_KW" || t === "END_PROGRAM") return "END PROGRAM";
  }
  return null;
}

/**
 * Runs all Fortran linter rules (M4070–M4084 and M4086–M4104) across a Fortran source string.
 */
export function lintFortranSource(source: string, options?: LintFortranOptions): FortranDiagnostic[] {
  const diagnostics: FortranDiagnostic[] = [];
  const norm: NormalizedFortran = normalizeFortranSource(source, { fixedForm: options?.fixedForm });

  const parser = getOrLoadLanguageWasmParser("fortran", import.meta.url, createWasmParserSync);
  const tree = parser.parse(norm.code);
  const root = tree?.rootNode as SyntaxNode | undefined;
  if (!root) return diagnostics;

  const formalFacts = options?.formalFacts;
  const hasFormalFact = (set: ReadonlySet<string> | undefined, name: string): boolean => {
    if (!set || set.size === 0) return false;
    return set.has(name) || set.has(name.toUpperCase()) || set.has(name.toLowerCase());
  };
  const lookupSymbolicShape = (node: SyntaxNode | null | undefined): readonly string[] | null => {
    if (!node || !formalFacts?.symbolicArrayShapes) return null;
    let cur: SyntaxNode | null | undefined = node;
    while (
      cur &&
      (cur.type === "Target" || cur.type === "Expression" || cur.type === "PrimaryExpression") &&
      cur.namedChildren.length === 1
    ) {
      cur = cur.namedChildren[0];
    }
    const keySource = cur?.type === "IDENTIFIER" ? cur.text.trim() : node.text.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(keySource)) {
      return (
        formalFacts.symbolicArrayShapes.get(keySource.toUpperCase()) ??
        formalFacts.symbolicArrayShapes.get(keySource) ??
        formalFacts.symbolicArrayShapes.get(keySource.toLowerCase()) ??
        null
      );
    }
    return null;
  };
  const parseSymbolicExtent = (raw: string): { base: string; offset: number } | { constVal: number } => {
    const clean = raw.replace(/\s+/g, "").toUpperCase();
    const colonIdx = clean.indexOf(":");
    const lo = colonIdx >= 0 ? clean.slice(0, colonIdx) : "1";
    const hi = colonIdx >= 0 ? clean.slice(colonIdx + 1) : clean;
    if (/^[+-]?\d+$/.test(lo) && /^[+-]?\d+$/.test(hi)) {
      return { constVal: Math.max(0, Number(hi) - Number(lo) + 1) };
    }
    const mLo = /^([+-]?\d+)$/.exec(lo);
    const mHi = /^([A-Z_][A-Z0-9_]*)(?:([+-])(\d+))?$/.exec(hi);
    if (mLo && mHi?.[1]) {
      const loNum = Number(mLo[1]);
      const hiOff = mHi[2] && mHi[3] ? (mHi[2] === "-" ? -Number(mHi[3]) : Number(mHi[3])) : 0;
      return { base: mHi[1], offset: hiOff - loNum + 1 };
    }
    return { base: clean, offset: 0 };
  };
  const symbolicShapesIncompatible = (a: readonly string[], b: readonly string[]): boolean => {
    if (a.length !== b.length) return true;
    for (let i = 0; i < a.length; i++) {
      const sa = parseSymbolicExtent(a[i]!);
      const sb = parseSymbolicExtent(b[i]!);
      if ("constVal" in sa && "constVal" in sb) {
        if (sa.constVal !== sb.constVal) return true;
      } else if ("base" in sa && "base" in sb) {
        if (sa.base === sb.base && sa.offset !== sb.offset) return true;
      }
    }
    return false;
  };

  const maxRealStorage = Math.max(options?.numRealStates ?? 0, norm.numRealStates);
  const maxIntStorage = Math.max(options?.numIntStates ?? 0, norm.numIntStates);

  const nodeRelated = (node: SyntaxNode, message: string): FortranRelatedLocation => {
    const sp = norm.mapSpan(node.startIndex, node.endIndex);
    return {
      message,
      ...(sp.endOffset > sp.startOffset ? { startOffset: sp.startOffset, endOffset: sp.endOffset } : {}),
      line: sp.line,
      col: sp.column,
      endLine: sp.endLine,
      endCol: sp.endColumn,
    };
  };

  const emit = (
    entry: (typeof FortranErrorCode)[keyof typeof FortranErrorCode] & { tags?: FortranDiagnosticTag[] | undefined },
    message: string,
    span: NormalizedSpanLocation,
    relatedInformation?: FortranRelatedLocation[] | undefined,
  ): void => {
    diagnostics.push({
      code: entry.code,
      id: entry.id,
      rule: entry.rule,
      severity: entry.severity,
      message,
      startOffset: span.startOffset,
      endOffset: span.endOffset,
      line: span.line,
      column: span.column,
      endLine: span.endLine,
      endColumn: span.endColumn,
      ...(entry.tags ? { tags: [...entry.tags] } : {}),
      ...(relatedInformation && relatedInformation.length > 0 ? { relatedInformation } : {}),
    });
  };

  const emitNode = (
    entry: (typeof FortranErrorCode)[keyof typeof FortranErrorCode] & { tags?: FortranDiagnosticTag[] | undefined },
    message: string,
    node: SyntaxNode,
    relatedInformation?: FortranRelatedLocation[] | undefined,
  ): void => {
    emit(entry, message, norm.mapSpan(node.startIndex, node.endIndex), relatedInformation);
  };

  // Pass 1: Collect modules, global procedure signatures, and top-level interface signatures
  const modules = new Map<string, ModuleInfo>();
  if (options?.externalModules) {
    if (options.externalModules instanceof Map) {
      for (const [k, v] of options.externalModules.entries()) {
        modules.set(k.toUpperCase(), v);
      }
    } else if (Array.isArray(options.externalModules)) {
      for (const m of options.externalModules) {
        modules.set(m.upper, m);
      }
    }
  }

  const globalProcs = new Map<string, ProcSignature>();
  const globalInterfaceProcs = new Map<string, ProcSignature>();
  const globalGenericInterfaces = new Map<string, FortranInterfaceGroup>();
  const commonBlocks = new Map<
    string,
    Array<{
      scope: UnitScope;
      vars: Array<{ name: string; upper: string; declDims: FortranDimensionInfo | null }>;
      node: SyntaxNode;
    }>
  >();

  const collectGlobalSignatures = (node: SyntaxNode): void => {
    const inner = unwrapStatement(node);
    if (!inner) return;
    if (inner.type === "ModuleDeclaration") {
      const modInfo = collectModuleInfo(inner);
      if (modInfo) {
        modules.set(modInfo.upper, modInfo);
        for (const [pName, pSig] of modInfo.procs.entries()) {
          if (!globalProcs.has(pName)) globalProcs.set(pName, pSig);
        }
      }
      return;
    }
    if (inner.type === "SubmoduleDeclaration") {
      for (const c of inner.namedChildren) {
        const sub = unwrapStatement(c);
        if (sub && (sub.type === "SubroutineDeclaration" || sub.type === "FunctionDeclaration")) {
          const subSig = collectProcedureSignature(sub, false);
          if (subSig && !globalProcs.has(subSig.upper)) globalProcs.set(subSig.upper, subSig);
        }
      }
      return;
    }
    if (inner.type === "SubroutineDeclaration" || inner.type === "FunctionDeclaration") {
      const sig = collectProcedureSignature(inner, false);
      if (sig) globalProcs.set(sig.upper, sig);
      for (const c of inner.namedChildren) {
        const sub = unwrapStatement(c);
        if (sub && (sub.type === "SubroutineDeclaration" || sub.type === "FunctionDeclaration")) {
          const subSig = collectProcedureSignature(sub, false);
          if (subSig) globalProcs.set(subSig.upper, subSig);
        }
      }
      return;
    }
    if (inner.type === "ProgramDeclaration") {
      for (const c of inner.namedChildren) {
        const sub = unwrapStatement(c);
        if (sub && (sub.type === "SubroutineDeclaration" || sub.type === "FunctionDeclaration")) {
          const subSig = collectProcedureSignature(sub, false);
          if (subSig) globalProcs.set(subSig.upper, subSig);
        }
      }
      return;
    }
    if (inner.type === "InterfaceBlock") {
      collectInterfaceBlock(inner, globalInterfaceProcs, globalGenericInterfaces);
      for (const [k, v] of globalInterfaceProcs.entries()) {
        if (!globalProcs.has(k)) globalProcs.set(k, v);
      }
    }
  };

  for (const child of root.namedChildren) {
    collectGlobalSignatures(child);
  }

  // Helper to create a new scope
  const makeScope = (kind: UnitScope["kind"], name: string, isPure: boolean, parent: UnitScope | null): UnitScope => {
    const s: UnitScope = {
      kind,
      name,
      upper: name.toUpperCase(),
      isPure,
      inDoConcurrent: parent ? parent.inDoConcurrent : false,
      hasImplicitNone: parent ? parent.hasImplicitNone : false,
      hasWildcardExternalUse: parent ? parent.hasWildcardExternalUse : false,
      parent,
      vars: new Map(),
      derivedTypes: new Map(),
      typeMetadata: new Map(),
      activeDoVars: [],
      usedProcs: new Map(),
      interfaceProcs: new Map(),
      genericInterfaces: new Map(),
      dependencies: new Map(),
      depLocations: new Map(),
    };
    if (!parent) {
      for (const r of norm.localReals) {
        const v = createVarInfo(r, null);
        v.type = { base: "REAL", byteSize: 4 };
        v.hasTypeDecl = true;
        v.isInitialized = true;
        s.vars.set(v.upper, v);
      }
      for (const iv of norm.localInts) {
        const v = createVarInfo(iv, null);
        v.type = { base: "INTEGER", byteSize: 4 };
        v.hasTypeDecl = true;
        v.isInitialized = true;
        s.vars.set(v.upper, v);
      }
    }
    return s;
  };

  const checkDimensionList = (dimListNode: SyntaxNode, arrName: string, scope: UnitScope): void => {
    for (const item of dimListNode.namedChildren) {
      if (item.type !== "SubscriptItem") continue;
      const hasColon = item.children.some((c) => c.text === ":");
      if (!hasColon) {
        const exprNode = item.namedChildren[0];
        if (exprNode) {
          analyzeExpr(exprNode, scope, { isInquiry: false });
          const val = evalConstantNumber(exprNode);
          if (val !== null && val <= 0) {
            emitNode(
              FortranErrorCode.ARRAY_DIMENSION_UNDERFLOW,
              FortranErrorCode.ARRAY_DIMENSION_UNDERFLOW.message(arrName, val),
              item,
            );
          }
        }
      } else {
        const exprs: SyntaxNode[] = [];
        for (const c of item.namedChildren) exprs.push(c);
        for (const e of exprs) analyzeExpr(e, scope, { isInquiry: false });
        const colonIdx = item.children.findIndex((c) => c.text === ":");
        if (colonIdx > 0 && colonIdx + 1 < item.children.length) {
          const beforeColon = item.children.slice(0, colonIdx).find((c) => c.isNamed);
          const afterColon = item.children.slice(colonIdx + 1).find((c) => c.isNamed);
          if (beforeColon && afterColon) {
            const lo = evalConstantNumber(beforeColon);
            const hi = evalConstantNumber(afterColon);
            if (lo !== null && hi !== null && hi < lo) {
              emitNode(
                FortranErrorCode.ARRAY_DIMENSION_UNDERFLOW,
                FortranErrorCode.ARRAY_DIMENSION_UNDERFLOW.message(arrName, hi - lo + 1),
                item,
              );
            }
          }
        }
      }
    }
  };

  type ExprShape = (number | null)[] | null;

  const isArrayElementNode = (node: SyntaxNode | null | undefined, scope: UnitScope): boolean => {
    let cur: SyntaxNode | null | undefined = node;
    while (
      cur &&
      (cur.type === "ArgumentItem" ||
        cur.type === "SubscriptItem" ||
        cur.type === "Expression" ||
        cur.type === "PrimaryExpression" ||
        cur.type === "Target")
    ) {
      if (cur.type === "SubscriptItem" && cur.children.some((c) => c.text === ":")) return false;
      cur = cur.namedChildren[0];
    }
    if (!cur || cur.type !== "ArrayOrCallRef") return false;
    const callee = cur.childForFieldName("callee");
    const args = cur.childForFieldName("arguments")?.namedChildren ?? [];
    if (args.some((a) => a.text.includes(":"))) return false;
    if (callee?.type === "IDENTIFIER") {
      const v = lookupVar(scope, callee.text.trim().toUpperCase());
      return Boolean(v?.dims);
    }
    if (callee?.type === "ComponentRef") {
      return true;
    }
    return false;
  };

  const inferExprShape = (node: SyntaxNode | null | undefined, scope: UnitScope): ExprShape => {
    if (!node) return null;
    switch (node.type) {
      case "NUMBER":
      case "STRING":
      case "BOOLEAN":
      case "SPECIAL_CONSTANT":
      case "StateRef":
      case "PortRef":
        return [];
      case "IDENTIFIER": {
        const u = node.text.trim().toUpperCase();
        const v = lookupVar(scope, u);
        if (v) {
          if (v.dims) return v.dims.shape;
          if (v.isExternal || (v.isFromUse && !v.hasTypeDecl && !v.hasDimensionDecl)) return null;
          return [];
        }
        const p = lookupProc(scope, u, globalProcs);
        if (p && p.kind === "FUNCTION") return p.returnDims ? p.returnDims.shape : [];
        return null;
      }
      case "ComponentRef": {
        const objNode = node.childForFieldName("object");
        const objType = inferExprType(objNode, scope);
        const objShape = inferExprShape(objNode, scope);
        const memName = node.childForFieldName("member")?.text.trim().toUpperCase();
        if (objType.base === "DERIVED" && objType.derivedName && memName) {
          const dt = lookupDerivedType(scope, objType.derivedName);
          const fld = dt?.get(memName);
          if (fld) {
            if (fld.dims) {
              if (objShape && objShape.length > 0) return null;
              return fld.dims.shape;
            }
            return objShape;
          }
        }
        return null;
      }
      case "ArrayOrCallRef": {
        const callee = node.childForFieldName("callee");
        const argList = node.childForFieldName("arguments");
        const args = argList?.namedChildren ?? [];
        if (!callee) return null;

        if (callee.type === "ComponentRef") {
          const baseShape = inferExprShape(callee, scope);
          if (!baseShape || baseShape.length === 0) return [];
          const outShape: (number | null)[] = [];
          for (let i = 0; i < args.length; i++) {
            const raw = args[i]!;
            const sub = raw.type === "ArgumentItem" ? (raw.namedChildren[0] ?? raw) : raw;
            if (sub.type === "SubscriptItem" && sub.children.some((c) => c.text === ":")) {
              outShape.push(null);
            }
          }
          return outShape;
        }

        const cUpper = callee.text.trim().toUpperCase();
        const v = lookupVar(scope, cUpper);
        if (v) {
          if (!v.dims) return [];
          if (args.length !== v.dims.rank) return null;
          const outShape: (number | null)[] = [];
          for (let idx = 0; idx < args.length; idx++) {
            const raw = args[idx]!;
            const sub = raw.type === "ArgumentItem" ? (raw.namedChildren[0] ?? raw) : raw;
            if (sub.type !== "SubscriptItem") {
              outShape.push(null);
              continue;
            }
            const hasColon = sub.children.some((c) => c.text === ":");
            if (!hasColon) continue;
            const parts = splitSubscriptAroundColons(sub);
            const loExpr = parts[0]?.[0];
            const hiExpr = parts[1]?.[0];
            const strideExpr = parts[2]?.[0];
            if (!loExpr && !hiExpr && !strideExpr) {
              outShape.push(v.dims.shape[idx] ?? null);
              continue;
            }
            const lo = loExpr ? evalConstantNumber(loExpr) : (v.dims.lowerBounds[idx] ?? null);
            const hi = hiExpr ? evalConstantNumber(hiExpr) : (v.dims.upperBounds[idx] ?? null);
            const stride = strideExpr ? evalConstantNumber(strideExpr) : 1;
            if (
              lo !== null &&
              hi !== null &&
              stride !== null &&
              stride !== 0 &&
              Number.isInteger(lo) &&
              Number.isInteger(hi) &&
              Number.isInteger(stride)
            ) {
              const ext =
                stride > 0
                  ? hi < lo
                    ? 0
                    : Math.floor((hi - lo) / stride) + 1
                  : hi > lo
                    ? 0
                    : Math.floor((lo - hi) / -stride) + 1;
              outShape.push(ext);
            } else {
              outShape.push(null);
            }
          }
          return outShape;
        }

        // Intrinsics
        if (
          cUpper === "SUM" ||
          cUpper === "PRODUCT" ||
          cUpper === "MAXVAL" ||
          cUpper === "MINVAL" ||
          cUpper === "COUNT" ||
          cUpper === "ANY" ||
          cUpper === "ALL" ||
          cUpper === "DOT_PRODUCT"
        ) {
          const hasDim = args.some((a) => {
            const inner = a.type === "ArgumentItem" ? (a.namedChildren[0] ?? a) : a;
            return (
              inner.type === "KeywordArgument" && inner.childForFieldName("name")?.text.trim().toUpperCase() === "DIM"
            );
          });
          return hasDim ||
            (cUpper !== "DOT_PRODUCT" && args.length >= 2 && !args[1]!.text.toUpperCase().includes("MASK"))
            ? null
            : [];
        }
        if (
          cUpper === "SIZE" ||
          cUpper === "ALLOCATED" ||
          cUpper === "ASSOCIATED" ||
          cUpper === "PRESENT" ||
          cUpper === "LEN" ||
          cUpper === "LEN_TRIM" ||
          cUpper === "KIND" ||
          cUpper === "SELECTED_REAL_KIND" ||
          cUpper === "SELECTED_INT_KIND"
        ) {
          return [];
        }
        if (cUpper === "TRANSPOSE" && args.length === 1) {
          const aShape = inferExprShape(args[0], scope);
          return aShape && aShape.length === 2 ? [aShape[1]!, aShape[0]!] : null;
        }
        if (cUpper === "MATMUL" && args.length === 2) {
          const aShape = inferExprShape(args[0], scope);
          const bShape = inferExprShape(args[1], scope);
          if (aShape && bShape) {
            if (aShape.length === 2 && bShape.length === 2) return [aShape[0]!, bShape[1]!];
            if (aShape.length === 2 && bShape.length === 1) return [aShape[0]!];
            if (aShape.length === 1 && bShape.length === 2) return [bShape[1]!];
          }
          return null;
        }
        if (
          cUpper === "RESHAPE" ||
          cUpper === "PACK" ||
          cUpper === "UNPACK" ||
          cUpper === "SPREAD" ||
          cUpper === "SHAPE" ||
          cUpper === "LBOUND" ||
          cUpper === "UBOUND"
        ) {
          return null;
        }
        if (INTRINSIC_FUNCTIONS.has(cUpper)) {
          let merged: ExprShape = [];
          for (const a of args) {
            const s = inferExprShape(a, scope);
            if (s === null) return null;
            if (s.length > 0) merged = s;
          }
          return merged;
        }

        const proc = lookupProc(scope, cUpper, globalProcs);
        if (proc && proc.kind === "FUNCTION") {
          if (proc.isElemental) {
            let merged: ExprShape = [];
            for (const a of args) {
              const s = inferExprShape(a, scope);
              if (s === null) return null;
              if (s.length > 0) merged = s;
            }
            return merged;
          }
          return proc.returnDims ? proc.returnDims.shape : [];
        }
        if (lookupDerivedType(scope, cUpper)) return [];
        return null;
      }
      case "ArrayConstructor": {
        const argList = node.namedChildren.find((c) => c.type === "ArgumentList");
        if (!argList) return [0];
        let total = 0;
        for (const raw of argList.namedChildren) {
          const inner = raw.type === "ArgumentItem" ? (raw.namedChildren[0] ?? raw) : raw;
          if (inner.type === "KeywordArgument") return null;
          const s = inferExprShape(inner, scope);
          if (s === null) return null;
          if (s.length === 0) total += 1;
          else if (s.length === 1 && s[0] !== null) total += s[0]!;
          else return null;
        }
        return [total];
      }
      case "Expression":
      case "SubscriptItem":
      case "ArgumentItem":
      case "Target":
        return inferExprShape(node.namedChildren[0], scope);
      case "KeywordArgument":
        return inferExprShape(node.childForFieldName("value"), scope);
      case "PrimaryExpression":
        return inferExprShape(node.childForFieldName("expr") ?? node.namedChildren[0], scope);
      case "UnaryExpression":
        return inferExprShape(node.childForFieldName("operand") ?? node.namedChildren[0], scope);
      case "BinaryExpression": {
        const leftNode = node.childForFieldName("left") ?? node.namedChildren[0];
        const rightNode = node.childForFieldName("right") ?? node.namedChildren[node.namedChildren.length - 1];
        const ls = inferExprShape(leftNode, scope);
        const rs = inferExprShape(rightNode, scope);
        if (ls === null || rs === null) return null;
        if (ls.length === 0) return rs;
        if (rs.length === 0) return ls;
        if (ls.length !== rs.length) return null;
        const merged: (number | null)[] = [];
        for (let i = 0; i < ls.length; i++) {
          const ld = ls[i]!;
          const rd = rs[i]!;
          if (ld !== null && rd !== null && ld !== rd) return null;
          merged.push(ld ?? rd);
        }
        return merged;
      }
      default:
        return null;
    }
  };

  const shapesConform = (a: readonly (number | null)[], b: readonly (number | null)[]): boolean => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const ad = a[i]!;
      const bd = b[i]!;
      if (ad !== null && bd !== null && ad !== bd) return false;
    }
    return true;
  };

  const extractBinaryOpInfo = (node: SyntaxNode): { opKind: string; opKey: string } | null => {
    for (const c of node.children) {
      if (c.text === "+" || c.text === "-" || c.text === "*" || c.text === "/") {
        return { opKind: c.text, opKey: `OPERATOR(${c.text})` };
      }
      if (
        c.type === "POWER_OP" ||
        c.type === "CONCAT_OP" ||
        c.type === "LOGICAL_OR" ||
        c.type === "LOGICAL_AND" ||
        c.type === "EQUALITY_OP" ||
        c.type === "RELATIONAL_OP"
      ) {
        const normTok = normalizeOperatorToken(c.text);
        return { opKind: c.type, opKey: `OPERATOR(${normTok})` };
      }
    }
    return null;
  };

  const findMatchingOperatorOverload = (
    opKey: string,
    argTypes: readonly FortranType[],
    scope: UnitScope,
  ): ProcSignature | undefined => {
    const gen = lookupGenericInterface(scope, opKey, globalGenericInterfaces);
    if (!gen) return undefined;
    const candidates: ProcSignature[] = [
      ...gen.overloads,
      ...gen.procNames.map((n) => lookupProc(scope, n, globalProcs)).filter((p): p is ProcSignature => Boolean(p)),
    ];
    for (const cand of candidates) {
      if (cand.kind !== "FUNCTION" || cand.params.length !== argTypes.length) continue;
      let ok = true;
      for (let i = 0; i < argTypes.length; i++) {
        const ft = cand.types.get(cand.params[i]!);
        if (ft && !typesMatchForArg(argTypes[i]!, ft, scope)) {
          ok = false;
          break;
        }
      }
      if (ok) return cand;
    }
    return undefined;
  };

  const makeEffectiveMethodSig = (sig: ProcSignature, method: FortranTypeBoundMethod): ProcSignature => {
    if (method.isNoPass || sig.params.length === 0) return sig;
    const passIdx = method.passArg ? sig.params.indexOf(method.passArg) : 0;
    const idxToDrop = passIdx >= 0 ? passIdx : 0;
    const effectiveParams = sig.params.filter((_, idx) => idx !== idxToDrop);
    let minArgs = 0;
    for (const p of effectiveParams) {
      if (!sig.optionalParams?.has(p)) minArgs++;
    }
    return {
      ...sig,
      params: effectiveParams,
      minArgs,
    };
  };

  const inferExprType = (node: SyntaxNode | null | undefined, scope: UnitScope): FortranType => {
    if (!node) return { base: "UNKNOWN" };
    switch (node.type) {
      case "NUMBER": {
        const p = parseFortranNumber(node.text);
        return { base: p?.isReal ? "REAL" : "INTEGER", byteSize: 4 };
      }
      case "STRING":
        return { base: "CHARACTER", byteSize: Math.max(1, node.text.length - 2) };
      case "BOOLEAN":
        return { base: "LOGICAL", byteSize: 4 };
      case "SPECIAL_CONSTANT":
        return node.text.trim().toUpperCase() === "FIRSTSTEP"
          ? { base: "INTEGER", byteSize: 4 }
          : { base: "REAL", byteSize: 4 };
      case "StateRef": {
        const arr = node.childForFieldName("array")?.text.trim().toUpperCase();
        return arr === "STORI" ? { base: "INTEGER", byteSize: 4 } : { base: "REAL", byteSize: 4 };
      }
      case "PortRef":
        return { base: "REAL", byteSize: 4 };
      case "IDENTIFIER": {
        const u = node.text.trim().toUpperCase();
        const v = lookupVar(scope, u);
        if (v) return v.type;
        const p = lookupProc(scope, u, globalProcs);
        if (p && p.kind === "FUNCTION") return p.returnType;
        return { base: "UNKNOWN" };
      }
      case "ComponentRef": {
        const objType = inferExprType(node.childForFieldName("object"), scope);
        const memName = node.childForFieldName("member")?.text.trim().toUpperCase();
        if (objType.base === "DERIVED" && objType.derivedName && memName) {
          const dt = lookupDerivedType(scope, objType.derivedName);
          const fld = dt?.get(memName);
          if (fld) return fld.type;
          const tm = lookupTypeMeta(scope, objType.derivedName);
          const meth = tm?.methods.get(memName);
          if (meth) {
            const sig = lookupProc(scope, meth.targetUpper, globalProcs);
            if (sig && sig.kind === "FUNCTION") return sig.returnType;
          }
        }
        return { base: "UNKNOWN" };
      }
      case "ArrayOrCallRef": {
        const callee = node.childForFieldName("callee");
        if (!callee) return { base: "UNKNOWN" };
        if (callee.type === "ComponentRef") {
          const objType = inferExprType(callee.childForFieldName("object"), scope);
          const memUpper = callee.childForFieldName("member")?.text.trim().toUpperCase();
          if (objType.base === "DERIVED" && objType.derivedName && memUpper) {
            const tm = lookupTypeMeta(scope, objType.derivedName);
            const fld = tm?.fields.get(memUpper);
            if (fld) return fld.type;
            const meth = tm?.methods.get(memUpper);
            if (meth) {
              const sig = lookupProc(scope, meth.targetUpper, globalProcs);
              if (sig && sig.kind === "FUNCTION") return sig.returnType;
            }
            const gen = tm?.generics.get(memUpper);
            if (gen) {
              const args = node.childForFieldName("arguments")?.namedChildren ?? [];
              for (const bUpper of gen.bindingUppers) {
                const m = tm?.methods.get(bUpper);
                const s = m ? lookupProc(scope, m.targetUpper, globalProcs) : undefined;
                if (s && s.kind === "FUNCTION") {
                  const eff = makeEffectiveMethodSig(s, m!);
                  if (checkSingleProcMatch(eff, args, "FUNCTION", scope).ok) return s.returnType;
                }
              }
            }
          }
          return inferExprType(callee, scope);
        }
        const cUpper = callee.text.trim().toUpperCase();
        const v = lookupVar(scope, cUpper);
        if (v) return v.type;
        const intr = INTRINSIC_FUNCTIONS.get(cUpper);
        if (intr !== undefined) {
          if (intr !== "UNKNOWN") return { base: intr };
          const argList = node.childForFieldName("arguments");
          const firstArg = argList?.namedChildren[0];
          if (firstArg) return inferExprType(firstArg, scope);
          return { base: "UNKNOWN" };
        }
        const gen = lookupGenericInterface(scope, cUpper, globalGenericInterfaces);
        if (gen) {
          const args = node.childForFieldName("arguments")?.namedChildren ?? [];
          for (const cand of [
            ...gen.overloads,
            ...gen.procNames
              .map((n) => lookupProc(scope, n, globalProcs))
              .filter((p): p is ProcSignature => Boolean(p)),
          ]) {
            if (cand.kind !== "FUNCTION") continue;
            if (checkSingleProcMatch(cand, args, "FUNCTION", scope).ok) return cand.returnType;
          }
          if (gen.overloads[0]?.kind === "FUNCTION") return gen.overloads[0].returnType;
        }
        const proc = lookupProc(scope, cUpper, globalProcs);
        if (proc && proc.kind === "FUNCTION") return proc.returnType;
        if (lookupDerivedType(scope, cUpper)) return { base: "DERIVED", derivedName: cUpper };
        return { base: "UNKNOWN" };
      }
      case "ArrayConstructor": {
        const argList = node.namedChildren.find((c) => c.type === "ArgumentList");
        const first = argList?.namedChildren[0];
        return first ? inferExprType(first, scope) : { base: "UNKNOWN" };
      }
      case "Expression":
      case "SubscriptItem":
      case "ArgumentItem":
      case "Target":
        return inferExprType(node.namedChildren[0], scope);
      case "KeywordArgument":
        return inferExprType(node.childForFieldName("value"), scope);
      case "PrimaryExpression":
        return inferExprType(node.childForFieldName("expr") ?? node.namedChildren[0], scope);
      case "UnaryExpression": {
        const isNot = node.children.some((c) => c.type === "LOGICAL_NOT");
        const opnd = inferExprType(node.childForFieldName("operand") ?? node.namedChildren[0], scope);
        if (opnd.base === "DERIVED" || (isNot && opnd.base !== "LOGICAL") || (!isNot && !isArithmeticType(opnd.base))) {
          const opKey = isNot
            ? "OPERATOR(.NOT.)"
            : `OPERATOR(${node.children.find((c) => c.text === "+" || c.text === "-")?.text ?? "-"})`;
          const ov = findMatchingOperatorOverload(opKey, [opnd], scope);
          if (ov) return ov.returnType;
        }
        if (isNot) return { base: "LOGICAL" };
        return opnd;
      }
      case "BinaryExpression": {
        const left = inferExprType(node.childForFieldName("left") ?? node.namedChildren[0], scope);
        const right = inferExprType(
          node.childForFieldName("right") ?? node.namedChildren[node.namedChildren.length - 1],
          scope,
        );
        const opInfo = extractBinaryOpInfo(node);
        if (opInfo && (left.base === "DERIVED" || right.base === "DERIVED")) {
          const ov = findMatchingOperatorOverload(opInfo.opKey, [left, right], scope);
          if (ov) return ov.returnType;
        }
        if (opInfo) {
          if (
            opInfo.opKind === "LOGICAL_OR" ||
            opInfo.opKind === "LOGICAL_AND" ||
            opInfo.opKind === "EQUALITY_OP" ||
            opInfo.opKind === "RELATIONAL_OP"
          ) {
            return { base: "LOGICAL" };
          }
          if (opInfo.opKind === "CONCAT_OP") {
            return { base: "CHARACTER" };
          }
        }
        if (left.base === "COMPLEX" || right.base === "COMPLEX") return { base: "COMPLEX" };
        if (left.base === "REAL" || right.base === "REAL") return { base: "REAL" };
        if (left.base === "INTEGER" && right.base === "INTEGER") return { base: "INTEGER" };
        return left.base !== "UNKNOWN" ? left : right;
      }
      default:
        return { base: "UNKNOWN" };
    }
  };

  const validateComponentRef = (
    compNode: SyntaxNode,
    scope: UnitScope,
    isWriteTarget: boolean,
    opts: { isInquiry: boolean; isCallCallee?: boolean },
  ): void => {
    const objNode = compNode.childForFieldName("object");
    const memNode = compNode.childForFieldName("member");
    if (!objNode) return;

    if (isWriteTarget) {
      if (objNode.type === "ComponentRef") {
        validateComponentRef(objNode, scope, true, opts);
      } else if (objNode.type === "ArrayOrCallRef") {
        const callee = objNode.childForFieldName("callee");
        if (callee?.type === "ComponentRef") {
          validateComponentRef(callee, scope, true, { ...opts, isCallCallee: true });
        }
        const argList = objNode.childForFieldName("arguments");
        for (const a of argList?.namedChildren ?? []) {
          analyzeExpr(a, scope, { isInquiry: false });
        }
      }
    } else {
      analyzeExpr(objNode, scope, { isInquiry: opts.isInquiry });
    }

    if (!memNode) return;
    const objType = inferExprType(objNode, scope);
    if (objType.base === "DERIVED" && objType.derivedName) {
      if (objType.derivedName === "*") return;
      const tm = lookupTypeMeta(scope, objType.derivedName);
      const dt = tm?.fields ?? lookupDerivedType(scope, objType.derivedName);
      if (dt || tm) {
        const memName = memNode.text.trim();
        const memUpper = memName.toUpperCase();
        const isField = dt?.has(memUpper) ?? false;
        const isMethod = (tm?.methods.has(memUpper) ?? false) || (tm?.generics.has(memUpper) ?? false);
        if (!isField && !isMethod) {
          if (opts.isCallCallee) return;
          emitNode(
            FortranErrorCode.UNKNOWN_DERIVED_COMPONENT,
            FortranErrorCode.UNKNOWN_DERIVED_COMPONENT.message(memName, objType.derivedName),
            memNode,
          );
        }
      }
    } else if (objType.base !== "UNKNOWN" && objType.base !== "DERIVED") {
      emitNode(
        FortranErrorCode.UNKNOWN_DERIVED_COMPONENT,
        FortranErrorCode.UNKNOWN_DERIVED_COMPONENT.message(memNode.text.trim(), formatTypeName(objType)),
        memNode,
      );
    }
  };

  const checkSingleProcMatch = (
    sig: ProcSignature,
    argItems: readonly SyntaxNode[],
    expectedKind: "SUBROUTINE" | "FUNCTION",
    scope: UnitScope,
  ): {
    ok: boolean;
    mismatchNode?: SyntaxNode;
    reason?: string;
    argDesc?: string;
    isCountMismatch?: boolean;
    isKeywordError?: boolean;
  } => {
    if (sig.kind !== expectedKind) {
      return { ok: false, reason: `expected ${sig.kind}, called as ${expectedKind}`, argDesc: "procedure kind" };
    }
    if (argItems.length > sig.params.length) {
      return {
        ok: false,
        isCountMismatch: true,
        reason: `expected ${sig.params.length} argument(s), got ${argItems.length}`,
        argDesc: "argument count",
      };
    }

    let seenKeyword = false;
    const assignedParams = new Set<string>();

    for (let idx = 0; idx < argItems.length; idx++) {
      const rawItem = argItems[idx]!;
      const item = rawItem.type === "ArgumentItem" ? (rawItem.namedChildren[0] ?? rawItem) : rawItem;
      let formalName: string | undefined;
      let valueNode: SyntaxNode | null = item;

      if (item.type === "KeywordArgument") {
        seenKeyword = true;
        formalName = item.childForFieldName("name")?.text.trim().toUpperCase();
        valueNode = item.childForFieldName("value");
        if (!formalName || !sig.params.includes(formalName)) {
          return {
            ok: false,
            isKeywordError: true,
            mismatchNode: item,
            argDesc: `keyword '${formalName ?? "?"}'`,
            reason: `unknown keyword argument '${formalName ?? "?"}'`,
          };
        }
        if (assignedParams.has(formalName)) {
          return {
            ok: false,
            isKeywordError: true,
            mismatchNode: item,
            argDesc: `keyword '${formalName}'`,
            reason: `duplicate keyword argument '${formalName}'`,
          };
        }
      } else {
        if (seenKeyword) {
          return {
            ok: false,
            isKeywordError: true,
            mismatchNode: item,
            argDesc: "positional argument",
            reason: "positional argument follows keyword argument",
          };
        }
        formalName = sig.params[idx];
      }

      if (!formalName) continue;
      assignedParams.add(formalName);
      const formalType = sig.types.get(formalName);
      const actualType = inferExprType(valueNode, scope);
      if (formalType && formalType.base !== "UNKNOWN" && actualType.base !== "UNKNOWN") {
        if (!typesMatchForArg(actualType, formalType, scope)) {
          return {
            ok: false,
            mismatchNode: valueNode ?? item,
            argDesc: `argument '${formalName}'`,
            reason: `expected ${formatTypeName(formalType)}, got ${formatTypeName(actualType)}`,
          };
        }
      }

      const formalRank = sig.ranks.get(formalName);
      const formalDims = sig.dims.get(formalName);
      const actualShape = inferExprShape(valueNode, scope);
      const actualRank = actualShape !== null ? actualShape.length : null;
      if (formalRank !== undefined && actualRank !== null && formalRank !== actualRank) {
        const elementalScalarAllowed = sig.isElemental && formalRank === 0;
        const storageAssocAllowed =
          isArrayElementNode(valueNode, scope) && formalRank > 0 && !formalDims?.isAssumedShape;
        if (!elementalScalarAllowed && !storageAssocAllowed) {
          return {
            ok: false,
            mismatchNode: valueNode ?? item,
            argDesc: `argument '${formalName}'`,
            reason: `expected rank ${formalRank}, got rank ${actualRank}`,
          };
        }
      }
    }

    for (const p of sig.params) {
      if (!assignedParams.has(p) && !sig.optionalParams?.has(p)) {
        return {
          ok: false,
          isCountMismatch: !seenKeyword,
          isKeywordError: seenKeyword,
          reason: seenKeyword
            ? `missing actual argument for required dummy argument '${p}'`
            : `expected ${sig.params.length} argument(s), got ${argItems.length}`,
          argDesc: "argument count",
        };
      }
    }

    return { ok: true };
  };

  const validateConcreteSignatureArgs = (
    callNode: SyntaxNode,
    procName: string,
    sig: ProcSignature,
    argItems: readonly SyntaxNode[],
    expectedKind: "SUBROUTINE" | "FUNCTION",
    scope: UnitScope,
    mismatchEntry: (typeof FortranErrorCode)[keyof typeof FortranErrorCode] | null,
  ): void => {
    if (sig.kind !== expectedKind) {
      if (mismatchEntry === FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR) {
        emitNode(
          FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR,
          FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR.message(
            procName,
            `expected ${sig.kind}, called as ${expectedKind}`,
          ),
          callNode,
        );
      } else {
        emitNode(
          FortranErrorCode.CALL_ARG_TYPE_MISMATCH,
          FortranErrorCode.CALL_ARG_TYPE_MISMATCH.message(
            procName,
            "procedure kind",
            `expected ${sig.kind}, called as ${expectedKind}`,
          ),
          callNode,
        );
      }
      return;
    }

    let seenKeyword = false;
    let hasKeywordError = false;
    const assignedParams = new Set<string>();

    for (let idx = 0; idx < argItems.length; idx++) {
      const rawItem = argItems[idx]!;
      const item = rawItem.type === "ArgumentItem" ? (rawItem.namedChildren[0] ?? rawItem) : rawItem;
      let formalName: string | undefined;
      let valueNode: SyntaxNode | null = item;

      if (item.type === "KeywordArgument") {
        seenKeyword = true;
        const kwRaw = item.childForFieldName("name")?.text.trim() ?? "?";
        formalName = kwRaw.toUpperCase();
        valueNode = item.childForFieldName("value");
        if (!formalName || !sig.params.includes(formalName)) {
          hasKeywordError = true;
          emitNode(
            FortranErrorCode.KEYWORD_ARG_MISMATCH,
            FortranErrorCode.KEYWORD_ARG_MISMATCH.message(procName, `unknown keyword argument '${kwRaw}'`),
            item,
          );
          continue;
        }
        if (assignedParams.has(formalName)) {
          hasKeywordError = true;
          emitNode(
            FortranErrorCode.KEYWORD_ARG_MISMATCH,
            FortranErrorCode.KEYWORD_ARG_MISMATCH.message(procName, `duplicate keyword argument '${kwRaw}'`),
            item,
          );
          continue;
        }
      } else {
        if (seenKeyword) {
          hasKeywordError = true;
          emitNode(
            FortranErrorCode.KEYWORD_ARG_MISMATCH,
            FortranErrorCode.KEYWORD_ARG_MISMATCH.message(procName, "positional argument follows keyword argument"),
            item,
          );
          continue;
        }
        formalName = sig.params[idx];
      }

      if (!formalName) continue;
      assignedParams.add(formalName);

      const formalType = sig.types.get(formalName);
      const actualType = inferExprType(valueNode, scope);
      if (formalType && formalType.base !== "UNKNOWN" && actualType.base !== "UNKNOWN") {
        if (!typesMatchForArg(actualType, formalType, scope)) {
          if (mismatchEntry === FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR) {
            emitNode(
              FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR,
              FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR.message(
                procName,
                `argument '${formalName}' expected ${formatTypeName(formalType)}, got ${formatTypeName(actualType)}`,
              ),
              valueNode ?? item,
            );
          } else {
            emitNode(
              FortranErrorCode.CALL_ARG_TYPE_MISMATCH,
              FortranErrorCode.CALL_ARG_TYPE_MISMATCH.message(
                procName,
                `argument '${formalName}'`,
                `expected ${formatTypeName(formalType)}, got ${formatTypeName(actualType)}`,
              ),
              valueNode ?? item,
            );
          }
        }
      }

      const formalRank = sig.ranks.get(formalName);
      const formalDims = sig.dims.get(formalName);
      const actualShape = inferExprShape(valueNode, scope);
      const actualRank = actualShape !== null ? actualShape.length : null;
      if (formalRank !== undefined && actualRank !== null && formalRank !== actualRank) {
        const elementalScalarAllowed = sig.isElemental && formalRank === 0;
        const storageAssocAllowed =
          isArrayElementNode(valueNode, scope) && formalRank > 0 && !formalDims?.isAssumedShape;
        if (!elementalScalarAllowed && !storageAssocAllowed) {
          if (mismatchEntry === FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR) {
            emitNode(
              FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR,
              FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR.message(
                procName,
                `argument '${formalName}' expected rank ${formalRank}, got rank ${actualRank}`,
              ),
              valueNode ?? item,
            );
          } else {
            emitNode(
              FortranErrorCode.CALL_ARG_TYPE_MISMATCH,
              FortranErrorCode.CALL_ARG_TYPE_MISMATCH.message(
                procName,
                `argument '${formalName}'`,
                `expected rank ${formalRank}, got rank ${actualRank}`,
              ),
              valueNode ?? item,
            );
          }
        }
      }
    }

    if (!hasKeywordError) {
      const missingRequired: string[] = [];
      for (const p of sig.params) {
        if (!assignedParams.has(p) && !sig.optionalParams?.has(p)) {
          missingRequired.push(p);
        }
      }
      if (argItems.length > sig.params.length) {
        if (mismatchEntry === FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR) {
          emitNode(
            FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR,
            FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR.message(
              procName,
              `expected at most ${sig.params.length} argument(s), got ${argItems.length}`,
            ),
            callNode,
          );
        } else if (expectedKind === "SUBROUTINE") {
          emitNode(
            FortranErrorCode.CALL_ARGUMENT_MISMATCH,
            FortranErrorCode.CALL_ARGUMENT_MISMATCH.message(procName, sig.params.length, argItems.length),
            callNode,
          );
        } else {
          emitNode(
            FortranErrorCode.CALL_ARG_TYPE_MISMATCH,
            FortranErrorCode.CALL_ARG_TYPE_MISMATCH.message(
              procName,
              "argument count",
              `expected ${sig.params.length} argument(s), got ${argItems.length}`,
            ),
            callNode,
          );
        }
      } else if (missingRequired.length > 0) {
        if (seenKeyword || (sig.optionalParams && sig.optionalParams.size > 0 && argItems.length >= sig.minArgs)) {
          emitNode(
            FortranErrorCode.KEYWORD_ARG_MISMATCH,
            FortranErrorCode.KEYWORD_ARG_MISMATCH.message(
              procName,
              `missing actual argument for required dummy argument '${missingRequired[0]}'`,
            ),
            callNode,
          );
        } else if (mismatchEntry === FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR) {
          emitNode(
            FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR,
            FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR.message(
              procName,
              `expected ${sig.params.length} argument(s), got ${argItems.length}`,
            ),
            callNode,
          );
        } else if (expectedKind === "SUBROUTINE") {
          emitNode(
            FortranErrorCode.CALL_ARGUMENT_MISMATCH,
            FortranErrorCode.CALL_ARGUMENT_MISMATCH.message(procName, sig.params.length, argItems.length),
            callNode,
          );
        } else {
          emitNode(
            FortranErrorCode.CALL_ARG_TYPE_MISMATCH,
            FortranErrorCode.CALL_ARG_TYPE_MISMATCH.message(
              procName,
              "argument count",
              `expected ${sig.params.length} argument(s), got ${argItems.length}`,
            ),
            callNode,
          );
        }
      }
    }
  };

  const validateProcedureCall = (
    callNode: SyntaxNode,
    procName: string,
    argItems: readonly SyntaxNode[],
    expectedKind: "SUBROUTINE" | "FUNCTION",
    scope: UnitScope,
  ): ProcSignature | undefined => {
    const procUpper = procName.toUpperCase();
    const genericGroup = lookupGenericInterface(scope, procUpper, globalGenericInterfaces);
    if (genericGroup) {
      const candidates: ProcSignature[] = [
        ...genericGroup.overloads,
        ...genericGroup.procNames
          .map((n) => lookupProc(scope, n, globalProcs))
          .filter((p): p is ProcSignature => Boolean(p)),
      ];
      for (const cand of candidates) {
        if (checkSingleProcMatch(cand, argItems, expectedKind, scope).ok) {
          return cand;
        }
      }
      if (candidates.length > 0) {
        emitNode(
          FortranErrorCode.GENERIC_INTERFACE_NO_MATCH,
          FortranErrorCode.GENERIC_INTERFACE_NO_MATCH.message(
            procName,
            `no specific procedure matches ${argItems.length} argument(s)`,
          ),
          callNode,
        );
      }
      return undefined;
    }

    const sig = lookupProc(scope, procUpper, globalProcs);
    if (!sig) return undefined;

    if (sig.fromInterface) {
      const check = checkSingleProcMatch(sig, argItems, expectedKind, scope);
      if (!check.ok) {
        if (check.isKeywordError) {
          emitNode(
            FortranErrorCode.KEYWORD_ARG_MISMATCH,
            FortranErrorCode.KEYWORD_ARG_MISMATCH.message(procName, check.reason ?? "keyword mismatch"),
            check.mismatchNode ?? callNode,
          );
        } else {
          emitNode(
            FortranErrorCode.INTERFACE_SIGNATURE_MISMATCH,
            FortranErrorCode.INTERFACE_SIGNATURE_MISMATCH.message(procName, check.reason ?? "signature mismatch"),
            check.mismatchNode ?? callNode,
          );
        }
      }
      return sig;
    }

    validateConcreteSignatureArgs(callNode, procName, sig, argItems, expectedKind, scope, null);
    return sig;
  };

  const validateTypeBoundCall = (
    callNode: SyntaxNode,
    compRef: SyntaxNode,
    argItems: readonly SyntaxNode[],
    expectedKind: "SUBROUTINE" | "FUNCTION",
    scope: UnitScope,
  ): { effectiveSig?: ProcSignature; rawSig?: ProcSignature; method?: FortranTypeBoundMethod } => {
    const objNode = compRef.childForFieldName("object");
    const memNode = compRef.childForFieldName("member");
    if (!objNode || !memNode) return {};
    const objType = inferExprType(objNode, scope);
    if (objType.base !== "DERIVED" || !objType.derivedName || objType.derivedName === "*") return {};
    const tm = lookupTypeMeta(scope, objType.derivedName);
    if (!tm) return {};

    const memName = memNode.text.trim();
    const memUpper = memName.toUpperCase();
    // If it's a data field (e.g. array component subscript) in an expression, do not treat as method
    if (expectedKind === "FUNCTION" && tm.fields.has(memUpper)) return {};

    const meth = tm.methods.get(memUpper);
    if (meth) {
      const rawSig = lookupProc(scope, meth.targetUpper, globalProcs);
      if (!rawSig) return { method: meth };
      const effectiveSig = makeEffectiveMethodSig(rawSig, meth);
      validateConcreteSignatureArgs(
        callNode,
        `${tm.name}%${memName}`,
        effectiveSig,
        argItems,
        expectedKind,
        scope,
        FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR,
      );
      return { effectiveSig, rawSig, method: meth };
    }

    const gen = tm.generics.get(memUpper);
    if (gen) {
      for (const bUpper of gen.bindingUppers) {
        const bm = tm.methods.get(bUpper);
        const bs = bm ? lookupProc(scope, bm.targetUpper, globalProcs) : undefined;
        if (bm && bs) {
          const eff = makeEffectiveMethodSig(bs, bm);
          if (checkSingleProcMatch(eff, argItems, expectedKind, scope).ok) {
            return { effectiveSig: eff, rawSig: bs, method: bm };
          }
        }
      }
      emitNode(
        FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR,
        FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR.message(
          tm.name,
          `no specific binding in generic '${memName}' matches ${argItems.length} argument(s)`,
        ),
        callNode,
      );
      return {};
    }

    emitNode(
      FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR,
      FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR.message(
        tm.name,
        `'${memName}' is not a type-bound procedure of derived type '${tm.name}'`,
      ),
      memNode,
    );
    return {};
  };

  const checkIdentifierRead = (idNode: SyntaxNode, scope: UnitScope, isInquiry: boolean, isCallee: boolean): void => {
    const name = idNode.text.trim();
    const upper = name.toUpperCase();

    if (BUILTIN_ENV_CONSTANTS.has(upper)) return;
    if (isCallee && (upper === "S" || upper === "SD" || upper === "X")) return;
    if (isCallee && (INTRINSIC_FUNCTIONS.has(upper) || INTRINSIC_SUBROUTINES.has(upper))) return;
    if (isCallee && lookupDerivedType(scope, upper)) return;
    if (isCallee && lookupGenericInterface(scope, upper, globalGenericInterfaces)) return;
    if (isCallee && lookupProc(scope, upper, globalProcs)) return;

    const found = lookupVarWithOwner(scope, upper);
    if (!found) {
      if (INTRINSIC_FUNCTIONS.has(upper) || INTRINSIC_SUBROUTINES.has(upper)) return;
      if (scope.hasImplicitNone && !scope.hasWildcardExternalUse) {
        emitNode(FortranErrorCode.UNDECLARED_VARIABLE, FortranErrorCode.UNDECLARED_VARIABLE.message(name), idNode);
      }
      return;
    }

    const { info: v, isHost } = found;
    v.readCount++;

    if (
      !isInquiry &&
      !isHost &&
      !v.isInitialized &&
      !v.isFromUse &&
      !v.isFunctionResult &&
      !v.isInCommon &&
      !hasFormalFact(formalFacts?.definitelyInitialized, name)
    ) {
      // Uninitialized read warning (M4071)
      if (!v.isDummy || v.intent === "out") {
        emitNode(
          FortranErrorCode.UNINITIALIZED_VARIABLE,
          FortranErrorCode.UNINITIALIZED_VARIABLE.message(name),
          idNode,
        );
        v.isInitialized = true; // Warn once per variable
      }
    }
  };

  const analyzeExpr = (node: SyntaxNode | null | undefined, scope: UnitScope, opts: { isInquiry: boolean }): void => {
    if (!node) return;
    switch (node.type) {
      case "IDENTIFIER":
        checkIdentifierRead(node, scope, opts.isInquiry, false);
        return;
      case "StateRef": {
        const arrNode = node.childForFieldName("array");
        const idxNode = node.childForFieldName("index");
        analyzeExpr(idxNode, scope, { isInquiry: false });
        if (arrNode && idxNode) {
          const arrUpper = arrNode.text.trim().toUpperCase();
          const idxVal = evalConstantNumber(idxNode);
          if (idxVal !== null && Number.isInteger(idxVal)) {
            const cap = arrUpper === "STORF" ? maxRealStorage : maxIntStorage;
            if (cap > 0 && idxVal > cap) {
              emitNode(
                FortranErrorCode.STORAGE_BOUNDS_OVERFLOW,
                FortranErrorCode.STORAGE_BOUNDS_OVERFLOW.message(arrUpper, idxVal, cap),
                node,
              );
            }
          }
        }
        return;
      }
      case "ComponentRef": {
        validateComponentRef(node, scope, false, opts);
        return;
      }
      case "ArrayOrCallRef": {
        const callee = node.childForFieldName("callee");
        const argList = node.childForFieldName("arguments");
        let calleeUpper = "";
        let calleeName = "";
        let isInquiryCall = opts.isInquiry;
        if (callee) {
          if (callee.type === "IDENTIFIER") {
            calleeName = callee.text.trim();
            calleeUpper = calleeName.toUpperCase();
            checkIdentifierRead(callee, scope, opts.isInquiry, true);
            if (INQUIRY_INTRINSICS.has(calleeUpper)) isInquiryCall = true;
          } else if (callee.type === "ComponentRef") {
            validateComponentRef(callee, scope, false, { isInquiry: opts.isInquiry, isCallCallee: true });
          } else {
            analyzeExpr(callee, scope, { isInquiry: opts.isInquiry });
          }
        }
        const args = argList?.namedChildren ?? [];
        if (argList) {
          // Math domain violation (M4084)
          if (DOMAIN_FUNCTIONS.has(calleeUpper) && args.length >= 1) {
            const arg0 = args[0]!;
            const val = evalConstantNumber(arg0);
            if (val !== null) {
              const bad =
                ((calleeUpper === "SQRT" || calleeUpper === "DSQRT") && val < 0) ||
                ((calleeUpper === "LOG" ||
                  calleeUpper === "LOG10" ||
                  calleeUpper === "ALOG" ||
                  calleeUpper === "DLOG" ||
                  calleeUpper === "DLOG10") &&
                  val <= 0) ||
                ((calleeUpper === "ASIN" ||
                  calleeUpper === "DASIN" ||
                  calleeUpper === "ACOS" ||
                  calleeUpper === "DACOS") &&
                  (val < -1 || val > 1));
              if (bad) {
                emitNode(
                  FortranErrorCode.MATH_DOMAIN_VIOLATION,
                  FortranErrorCode.MATH_DOMAIN_VIOLATION.message(callee!.text.trim(), arg0.text.trim()),
                  node,
                );
              }
            }
          }

          for (const rawArg of args) {
            const item = rawArg.type === "ArgumentItem" ? (rawArg.namedChildren[0] ?? rawArg) : rawArg;
            if (item.type === "KeywordArgument") {
              analyzeExpr(item.childForFieldName("value"), scope, { isInquiry: isInquiryCall });
            } else {
              analyzeExpr(item, scope, { isInquiry: isInquiryCall });
            }
          }
        }

        // Validate type-bound FUNCTION call (M4101 / M4099 / M4089 / M4103)
        if (callee?.type === "ComponentRef") {
          const tbRes = validateTypeBoundCall(node, callee, args, "FUNCTION", scope);
          const sig = tbRes.rawSig;
          if (sig && !sig.isPure) {
            if (scope.isPure) {
              emitNode(
                FortranErrorCode.PURE_PROCEDURE_VIOLATION,
                FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
                  scope.name,
                  `calls non-pure type-bound function '${sig.name}'`,
                ),
                node,
              );
            }
            if (scope.inDoConcurrent) {
              emitNode(
                FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT,
                FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT.message(`call to non-pure function '${sig.name}'`),
                node,
              );
            }
          }
        } else if (calleeUpper && !INTRINSIC_FUNCTIONS.has(calleeUpper) && !lookupDerivedType(scope, calleeUpper)) {
          // Validate user-defined FUNCTION or INTERFACE calls (M4089 / M4093 / M4096 / M4099 / M4100 / M4103)
          const vCallee = lookupVar(scope, calleeUpper);
          if (!vCallee || (vCallee.isFunctionResult && !vCallee.dims) || vCallee.isExternal) {
            const matchedSig = validateProcedureCall(node, calleeName, args, "FUNCTION", scope);
            if (matchedSig && !matchedSig.isPure) {
              if (scope.isPure) {
                emitNode(
                  FortranErrorCode.PURE_PROCEDURE_VIOLATION,
                  FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
                    scope.name,
                    `calls non-pure function '${calleeName}'`,
                  ),
                  node,
                );
              }
              if (scope.inDoConcurrent) {
                emitNode(
                  FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT,
                  FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT.message(`call to non-pure function '${calleeName}'`),
                  node,
                );
              }
            }
          }
        }
        return;
      }
      case "BinaryExpression": {
        const leftNode = node.childForFieldName("left") ?? node.namedChildren[0];
        const rightNode = node.childForFieldName("right") ?? node.namedChildren[node.namedChildren.length - 1];
        analyzeExpr(leftNode, scope, { isInquiry: false });
        analyzeExpr(rightNode, scope, { isInquiry: false });

        const opInfo = extractBinaryOpInfo(node);
        const opKind = opInfo?.opKind ?? null;

        // M4072: constant division by zero
        if (opKind === "/" && rightNode) {
          const rVal = evalConstantNumber(rightNode);
          if (rVal === 0) {
            emitNode(
              FortranErrorCode.CONSTANT_DIVISION_BY_ZERO,
              FortranErrorCode.CONSTANT_DIVISION_BY_ZERO.message(),
              rightNode,
            );
          }
        }

        // M4094: array conformance on binary expressions
        if (leftNode && rightNode) {
          const ls = inferExprShape(leftNode, scope);
          const rs = inferExprShape(rightNode, scope);
          if (ls !== null && rs !== null && ls.length > 0 && rs.length > 0 && !shapesConform(ls, rs)) {
            emitNode(
              FortranErrorCode.ARRAY_SHAPE_MISMATCH,
              FortranErrorCode.ARRAY_SHAPE_MISMATCH.message(formatShape(ls), formatShape(rs)),
              node,
            );
          } else {
            const symLs = lookupSymbolicShape(leftNode);
            const symRs = lookupSymbolicShape(rightNode);
            if (symLs && symRs && symLs.length > 0 && symRs.length > 0 && symbolicShapesIncompatible(symLs, symRs)) {
              emitNode(
                FortranErrorCode.ARRAY_SHAPE_MISMATCH,
                FortranErrorCode.ARRAY_SHAPE_MISMATCH.message(`(${symLs.join(",")})`, `(${symRs.join(",")})`),
                node,
              );
            }
          }
        }

        // M4086 / M4100: binary type compatibility & OPERATOR(...) overload resolution
        if (leftNode && rightNode && opInfo) {
          const lt = inferExprType(leftNode, scope);
          const rt = inferExprType(rightNode, scope);
          if (lt.base !== "UNKNOWN" && rt.base !== "UNKNOWN") {
            let intrinsicOk = true;
            let expectedLhsStr = formatTypeName(lt);
            let actualRhsStr = formatTypeName(rt);
            if (
              opInfo.opKind === "+" ||
              opInfo.opKind === "-" ||
              opInfo.opKind === "*" ||
              opInfo.opKind === "/" ||
              opInfo.opKind === "POWER_OP"
            ) {
              intrinsicOk = isArithmeticType(lt.base) && isArithmeticType(rt.base);
            } else if (opInfo.opKind === "CONCAT_OP") {
              intrinsicOk = lt.base === "CHARACTER" && rt.base === "CHARACTER";
              expectedLhsStr = "CHARACTER";
              actualRhsStr = lt.base !== "CHARACTER" ? formatTypeName(lt) : formatTypeName(rt);
            } else if (opInfo.opKind === "LOGICAL_OR" || opInfo.opKind === "LOGICAL_AND") {
              intrinsicOk = lt.base === "LOGICAL" && rt.base === "LOGICAL";
              expectedLhsStr = "LOGICAL";
              actualRhsStr = lt.base !== "LOGICAL" ? formatTypeName(lt) : formatTypeName(rt);
            } else if (opInfo.opKind === "EQUALITY_OP" || opInfo.opKind === "RELATIONAL_OP") {
              const bothArith = isArithmeticType(lt.base) && isArithmeticType(rt.base);
              intrinsicOk = bothArith || (lt.base === rt.base && lt.base !== "DERIVED");
            }

            if (!intrinsicOk) {
              const genOp = lookupGenericInterface(scope, opInfo.opKey, globalGenericInterfaces);
              if (genOp) {
                const ov = findMatchingOperatorOverload(opInfo.opKey, [lt, rt], scope);
                if (!ov) {
                  emitNode(
                    FortranErrorCode.GENERIC_INTERFACE_NO_MATCH,
                    FortranErrorCode.GENERIC_INTERFACE_NO_MATCH.message(
                      opInfo.opKey,
                      `no overload matches (${formatTypeName(lt)}, ${formatTypeName(rt)})`,
                    ),
                    node,
                  );
                }
              } else {
                emitNode(
                  FortranErrorCode.TYPE_MISMATCH,
                  FortranErrorCode.TYPE_MISMATCH.message(expectedLhsStr, actualRhsStr),
                  node,
                );
              }
            }
          }
        }
        return;
      }
      case "UnaryExpression": {
        const opndNode = node.childForFieldName("operand") ?? node.namedChildren[0];
        analyzeExpr(opndNode, scope, { isInquiry: false });
        const isNot = node.children.some((c) => c.type === "LOGICAL_NOT");
        const ot = inferExprType(opndNode, scope);
        if (ot.base !== "UNKNOWN") {
          const intrinsicOk = isNot ? ot.base === "LOGICAL" : isArithmeticType(ot.base);
          if (!intrinsicOk) {
            const opKey = isNot
              ? "OPERATOR(.NOT.)"
              : `OPERATOR(${node.children.find((c) => c.text === "+" || c.text === "-")?.text ?? "-"})`;
            const genOp = lookupGenericInterface(scope, opKey, globalGenericInterfaces);
            if (genOp) {
              const ov = findMatchingOperatorOverload(opKey, [ot], scope);
              if (!ov) {
                emitNode(
                  FortranErrorCode.GENERIC_INTERFACE_NO_MATCH,
                  FortranErrorCode.GENERIC_INTERFACE_NO_MATCH.message(
                    opKey,
                    `no overload matches (${formatTypeName(ot)})`,
                  ),
                  node,
                );
              }
            } else if (isNot) {
              emitNode(
                FortranErrorCode.TYPE_MISMATCH,
                FortranErrorCode.TYPE_MISMATCH.message("LOGICAL", formatTypeName(ot)),
                node,
              );
            } else {
              emitNode(
                FortranErrorCode.TYPE_MISMATCH,
                FortranErrorCode.TYPE_MISMATCH.message("NUMERIC", formatTypeName(ot)),
                node,
              );
            }
          }
        }
        return;
      }
      default: {
        for (const c of node.namedChildren) {
          analyzeExpr(c, scope, opts);
        }
      }
    }
  };

  const collectRhsIdents = (node: SyntaxNode | null | undefined, out: Set<string>): void => {
    if (!node) return;
    if (node.type === "IDENTIFIER") {
      const u = node.text.trim().toUpperCase();
      if (!INTRINSIC_FUNCTIONS.has(u) && !BUILTIN_ENV_CONSTANTS.has(u)) {
        out.add(u);
      }
      return;
    }
    if (node.type === "ArrayOrCallRef") {
      const argList = node.childForFieldName("arguments");
      if (argList) collectRhsIdents(argList, out);
      return;
    }
    if (node.type === "StateRef" || node.type === "PortRef") return;
    for (const c of node.namedChildren) collectRhsIdents(c, out);
  };

  const extractTargetBase = (
    targetNode: SyntaxNode,
  ): { baseNode: SyntaxNode | null; isScalarIdent: boolean; isStateOrPort: boolean; subscriptNodes: SyntaxNode[] } => {
    const inner = targetNode.type === "Target" ? (targetNode.namedChildren[0] ?? null) : targetNode;
    if (!inner) return { baseNode: null, isScalarIdent: false, isStateOrPort: false, subscriptNodes: [] };
    if (inner.type === "IDENTIFIER") {
      return { baseNode: inner, isScalarIdent: true, isStateOrPort: false, subscriptNodes: [] };
    }
    if (inner.type === "StateRef" || inner.type === "PortRef") {
      return { baseNode: inner, isScalarIdent: false, isStateOrPort: true, subscriptNodes: [] };
    }
    if (inner.type === "ArrayOrCallRef") {
      const callee = inner.childForFieldName("callee");
      const argList = inner.childForFieldName("arguments");
      const base = callee?.type === "ComponentRef" ? extractTargetBase(callee).baseNode : callee;
      return {
        baseNode: base ?? null,
        isScalarIdent: false,
        isStateOrPort: false,
        subscriptNodes: argList ? argList.namedChildren : [],
      };
    }
    if (inner.type === "ComponentRef") {
      let cur: SyntaxNode | null = inner;
      while (cur && cur.type === "ComponentRef") {
        cur = cur.childForFieldName("object");
      }
      if (cur && cur.type === "ArrayOrCallRef") {
        const res = extractTargetBase(cur);
        return {
          baseNode: res.baseNode,
          isScalarIdent: false,
          isStateOrPort: false,
          subscriptNodes: res.subscriptNodes,
        };
      }
      return { baseNode: cur, isScalarIdent: false, isStateOrPort: false, subscriptNodes: [] };
    }
    return { baseNode: null, isScalarIdent: false, isStateOrPort: false, subscriptNodes: [] };
  };

  const analyzeTargetWrite = (targetNode: SyntaxNode, scope: UnitScope): void => {
    const inner = targetNode.type === "Target" ? (targetNode.namedChildren[0] ?? null) : targetNode;
    if (!inner) return;
    if (inner.type === "StateRef" || inner.type === "PortRef") {
      analyzeExpr(inner, scope, { isInquiry: false });
      return;
    }
    if (inner.type === "ComponentRef") {
      validateComponentRef(inner, scope, true, { isInquiry: false });
    } else if (inner.type === "ArrayOrCallRef") {
      const callee = inner.childForFieldName("callee");
      if (callee?.type === "ComponentRef") {
        validateComponentRef(callee, scope, true, { isInquiry: false });
      }
    }
    const { baseNode, isScalarIdent, subscriptNodes } = extractTargetBase(targetNode);
    for (const sub of subscriptNodes) {
      analyzeExpr(sub, scope, { isInquiry: false });
    }
    if (!baseNode || baseNode.type !== "IDENTIFIER") return;
    const name = baseNode.text.trim();
    const upper = name.toUpperCase();

    // M4075: DO-loop index mutation
    if (isScalarIdent && scope.activeDoVars.includes(upper)) {
      emitNode(
        FortranErrorCode.DO_LOOP_INDEX_MUTATION,
        FortranErrorCode.DO_LOOP_INDEX_MUTATION.message(name),
        baseNode,
      );
    }

    const found = lookupVarWithOwner(scope, upper);
    if (!found) {
      if (!isScalarIdent && (upper === "S" || upper === "SD" || upper === "X")) return;
      if (scope.hasImplicitNone && !scope.hasWildcardExternalUse && !BUILTIN_ENV_CONSTANTS.has(upper)) {
        emitNode(FortranErrorCode.UNDECLARED_VARIABLE, FortranErrorCode.UNDECLARED_VARIABLE.message(name), baseNode);
      }
      return;
    }

    const { info: v, isHost } = found;
    if (v.intent === "in" || v.isParam) {
      emitNode(FortranErrorCode.INTENT_IN_MUTATION, FortranErrorCode.INTENT_IN_MUTATION.message(name), baseNode);
    }

    if (scope.isPure && (isHost || v.isFromUse || v.isInCommon)) {
      emitNode(
        FortranErrorCode.PURE_PROCEDURE_VIOLATION,
        FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(scope.name, `modifies non-local variable '${name}'`),
        baseNode,
      );
    }

    v.writeCount++;
    v.isInitialized = true;
  };

  const analyzeStatementList = (nodes: readonly SyntaxNode[], scope: UnitScope, inProcBody: boolean): void => {
    let terminated = false;
    let terminatorStmt: SyntaxNode | null = null;
    let flaggedDeadInBlock = false;

    for (const rawNode of nodes) {
      if (rawNode.type === "ERROR" || rawNode.isMissing) continue;
      const stmt = unwrapStatement(rawNode);
      if (!stmt) continue;

      const labelNode = getStatementLabelNode(rawNode);
      const isControlOrEnd =
        stmt.type === "SubroutineDeclaration" ||
        stmt.type === "FunctionDeclaration" ||
        stmt.type === "DeclarationStatement" ||
        stmt.type === "DimensionStatement" ||
        stmt.type === "ParameterStatement" ||
        stmt.type === "CommonStatement" ||
        stmt.type === "EquivalenceStatement" ||
        stmt.type === "DataStatement" ||
        stmt.type === "ImplicitStatement" ||
        stmt.type === "UseStatement" ||
        stmt.type === "TypeDeclaration" ||
        stmt.type === "InterfaceBlock" ||
        stmt.type === "ExternalStatement" ||
        stmt.type === "IntrinsicStatement" ||
        stmt.type === "PublicPrivateStatement" ||
        stmt.type === "SaveStatement" ||
        stmt.type === "FormatStatement" ||
        stmt.type === "ImportStatement" ||
        stmt.type === "ProcedureDeclarationStatement" ||
        stmt.type === "CodimensionStatement";

      // A labeled executable statement can be branched to via GOTO
      if (labelNode) {
        terminated = false;
        terminatorStmt = null;
        flaggedDeadInBlock = false;
      }

      if (terminated && !isControlOrEnd && !flaggedDeadInBlock) {
        emitNode(
          FortranErrorCode.DEAD_CODE_AFTER_RETURN,
          FortranErrorCode.DEAD_CODE_AFTER_RETURN.message(),
          stmt,
          terminatorStmt ? [nodeRelated(terminatorStmt, "Control flow terminated here.")] : undefined,
        );
        flaggedDeadInBlock = true;
      }

      if (stmt.type === "SubroutineDeclaration" || stmt.type === "FunctionDeclaration") {
        analyzeProgramUnit(stmt, scope);
        continue;
      }

      analyzeStatement(stmt, scope, inProcBody);

      if (
        stmt.type === "ReturnStatement" ||
        stmt.type === "StopStatement" ||
        stmt.type === "ExitStatement" ||
        stmt.type === "CycleStatement"
      ) {
        terminated = true;
        terminatorStmt = stmt;
      }
    }
  };

  const analyzeStatement = (stmt: SyntaxNode, scope: UnitScope, _inProcBody: boolean): void => {
    switch (stmt.type) {
      case "ImplicitStatement": {
        if (stmt.children.some((c) => c.type === "NONE_KEYWORD")) {
          scope.hasImplicitNone = true;
        }
        return;
      }

      case "UseStatement": {
        const modNode = stmt.childForFieldName("module");
        if (!modNode) return;
        const modUpper = modNode.text.trim().toUpperCase();
        const modInfo = modules.get(modUpper);
        const hasOnly = stmt.children.some((c) => c.type === "ONLY_KEYWORD");
        const onlyItems = stmt.namedChildren.filter((c) => c.type === "UseOnlyItem");
        const renames = stmt.namedChildren.filter((c) => c.type === "UseRename");

        if (!modInfo) {
          if (!hasOnly) {
            scope.hasWildcardExternalUse = true;
          } else {
            for (const item of onlyItems) {
              const renameNode = item.namedChildren.find((c) => c.type === "UseRename");
              const localId = renameNode
                ? renameNode.childForFieldName("local")
                : item.children.find((c) => c.type === "IDENTIFIER");
              if (localId) {
                const v = createVarInfo(localId.text.trim(), localId);
                v.isFromUse = true;
                v.isInitialized = true;
                scope.vars.set(v.upper, v);
              }
            }
          }
          return;
        }

        const importSymbol = (origUpper: string, localName: string): void => {
          const modVar = modInfo.vars.get(origUpper);
          if (modVar) {
            const copy: VarInfo = {
              ...modVar,
              name: localName,
              upper: localName.toUpperCase(),
              isFromUse: true,
              isInitialized: true,
              readCount: 0,
              writeCount: 0,
              declNode: null,
            };
            scope.vars.set(copy.upper, copy);
          }
          const modProc = modInfo.procs.get(origUpper);
          if (modProc) {
            scope.usedProcs.set(localName.toUpperCase(), modProc);
          }
          const modIfaceProc = modInfo.interfaceProcs.get(origUpper);
          if (modIfaceProc) {
            scope.interfaceProcs.set(localName.toUpperCase(), modIfaceProc);
          }
          const modGen = modInfo.genericInterfaces.get(origUpper);
          if (modGen) {
            scope.genericInterfaces.set(localName.toUpperCase(), modGen);
          }
          const modDt = modInfo.derivedTypes.get(origUpper);
          if (modDt) {
            scope.derivedTypes.set(localName.toUpperCase(), modDt);
          }
          const modMeta = modInfo.typeMetadata?.get(origUpper);
          if (modMeta) {
            scope.typeMetadata.set(localName.toUpperCase(), modMeta);
          }
        };

        if (hasOnly) {
          for (const item of onlyItems) {
            const renameNode = item.namedChildren.find((c) => c.type === "UseRename");
            if (renameNode) {
              const localId = renameNode.childForFieldName("local");
              const origId = renameNode.childForFieldName("original");
              if (localId && origId) {
                importSymbol(origId.text.trim().toUpperCase(), localId.text.trim());
              }
            } else {
              const idNode = item.children.find((c) => c.type === "IDENTIFIER");
              if (idNode) {
                importSymbol(idNode.text.trim().toUpperCase(), idNode.text.trim());
              }
            }
          }
        } else {
          for (const [origUpper, modVar] of modInfo.vars.entries()) {
            importSymbol(origUpper, modVar.name);
          }
          for (const [origUpper, modProc] of modInfo.procs.entries()) {
            scope.usedProcs.set(origUpper, modProc);
          }
          for (const [origUpper, modIfaceProc] of modInfo.interfaceProcs.entries()) {
            scope.interfaceProcs.set(origUpper, modIfaceProc);
          }
          for (const [origUpper, modGen] of modInfo.genericInterfaces.entries()) {
            scope.genericInterfaces.set(origUpper, modGen);
          }
          for (const [origUpper, dt] of modInfo.derivedTypes.entries()) {
            scope.derivedTypes.set(origUpper, dt);
          }
          if (modInfo.typeMetadata) {
            for (const [origUpper, tm] of modInfo.typeMetadata.entries()) {
              scope.typeMetadata.set(origUpper, tm);
            }
          }
          for (const rn of renames) {
            const localId = rn.childForFieldName("local");
            const origId = rn.childForFieldName("original");
            if (localId && origId) {
              importSymbol(origId.text.trim().toUpperCase(), localId.text.trim());
            }
          }
        }
        return;
      }

      case "TypeDeclaration": {
        const dt = collectTypeDeclaration(
          stmt,
          (u) => lookupTypeMeta(scope, u),
          (u) => lookupDerivedType(scope, u),
        );
        if (dt) {
          scope.derivedTypes.set(dt.upper, dt.fields);
          scope.typeMetadata.set(dt.upper, dt);
          if (!dt.isAbstract) {
            for (const m of dt.methods.values()) {
              if (m.isDeferred) {
                emitNode(
                  FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR,
                  FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR.message(
                    dt.name,
                    `non-abstract type cannot contain unimplemented DEFERRED procedure '${m.bindingName}'`,
                  ),
                  m.node ?? stmt,
                );
              }
            }
          }
        }
        return;
      }

      case "InterfaceBlock": {
        collectInterfaceBlock(stmt, scope.interfaceProcs, scope.genericInterfaces);
        for (const c of stmt.namedChildren) {
          const inner = unwrapStatement(c);
          if (inner && (inner.type === "SubroutineDeclaration" || inner.type === "FunctionDeclaration")) {
            const hdr = getHeaderPrefixes(inner);
            if (hdr.isBindC) checkBindCProcedure(inner);
          }
        }
        return;
      }

      case "ProcedureDeclarationStatement": {
        const dl = stmt.childForFieldName("declarators") ?? stmt.namedChildren.find((c) => c.type === "DeclaratorList");
        for (const d of dl?.namedChildren ?? []) {
          if (d.type !== "Declarator") continue;
          const idN = d.childForFieldName("name") ?? d.children.find((c) => c.type === "IDENTIFIER");
          if (!idN) continue;
          const vName = idN.text.trim();
          const vUpper = vName.toUpperCase();
          const v = scope.vars.get(vUpper) ?? createVarInfo(vName, idN);
          v.hasTypeDecl = true;
          v.isPointer = true;
          v.isInitialized = true;
          scope.vars.set(vUpper, v);
        }
        return;
      }

      case "DeclarationStatement": {
        const attrs = extractDeclarationAttributes(stmt);
        const declList =
          stmt.childForFieldName("declarators") ?? stmt.namedChildren.find((c) => c.type === "DeclaratorList");
        if (!declList) return;

        // M4101: direct non-polymorphic instantiation of ABSTRACT derived type
        if (attrs.varType.base === "DERIVED" && !attrs.varType.isPolymorphic && attrs.varType.derivedName) {
          const tm = lookupTypeMeta(scope, attrs.varType.derivedName);
          if (tm?.isAbstract) {
            emitNode(
              FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR,
              FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR.message(
                tm.name,
                `cannot declare non-polymorphic object of ABSTRACT type '${tm.name}'`,
              ),
              stmt,
            );
          }
        }

        // Check dimension attributes on DeclarationStatement
        for (const dlNode of attrs.dimListNodes) {
          const firstDeclId = declList.namedChildren[0]?.childForFieldName("name")?.text.trim() ?? "array";
          checkDimensionList(dlNode, firstDeclId, scope);
        }

        if (scope.isPure && attrs.isSave) {
          emitNode(
            FortranErrorCode.PURE_PROCEDURE_VIOLATION,
            FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
              scope.name,
              "SAVE attribute is not allowed in PURE procedures",
            ),
            stmt,
          );
        }

        for (const decl of declList.namedChildren) {
          if (decl.type !== "Declarator") continue;
          const idNode = decl.childForFieldName("name") ?? decl.children.find((c) => c.type === "IDENTIFIER");
          if (!idNode) continue;
          const vName = idNode.text.trim();
          const vUpper = vName.toUpperCase();

          const dimsNode = decl.childForFieldName("dimensions");
          if (dimsNode) {
            checkDimensionList(dimsNode, vName, scope);
          }
          const declDims = extractDimensionInfo(dimsNode) ?? attrs.attrDimInfo;
          const declLen = getDeclaratorCharLength(decl, attrs.varType);
          const varTypeCopy: FortranType = { ...attrs.varType, byteSize: declLen.byteSize };

          const initNode = decl.childForFieldName("init");
          if (initNode) {
            analyzeExpr(initNode, scope, { isInquiry: false });
            if (scope.isPure && !attrs.isParam && !attrs.isPointer) {
              emitNode(
                FortranErrorCode.PURE_PROCEDURE_VIOLATION,
                FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
                  scope.name,
                  `local variable '${vName}' cannot have implicit SAVE initialization`,
                ),
                decl,
              );
            }
            const initType = inferExprType(initNode, scope);
            if (!typesCompatibleForAssignment(varTypeCopy, initType, scope)) {
              emitNode(
                FortranErrorCode.TYPE_MISMATCH,
                FortranErrorCode.TYPE_MISMATCH.message(formatTypeName(varTypeCopy), formatTypeName(initType)),
                decl,
              );
            }
          }

          const existing = scope.vars.get(vUpper);
          if (existing && existing.hasTypeDecl) {
            emitNode(
              FortranErrorCode.DUPLICATE_DECLARATION,
              FortranErrorCode.DUPLICATE_DECLARATION.message(vName),
              idNode,
              existing.declNode ? [nodeRelated(existing.declNode, `Previous declaration of '${vName}'.`)] : undefined,
            );
            continue;
          }

          const v = existing ?? createVarInfo(vName, idNode);
          v.type = varTypeCopy;
          v.byteSize = declLen.byteSize;
          v.isAssumedLengthChar = attrs.isAssumedLengthChar || declLen.isAssumedLengthChar;
          if (declDims) v.dims = declDims;
          v.hasTypeDecl = true;
          v.hasDimensionDecl = v.hasDimensionDecl || attrs.hasDimAttr || Boolean(dimsNode);
          v.isParam = v.isParam || attrs.isParam;
          v.isSave = v.isSave || attrs.isSave;
          v.isAllocatable = v.isAllocatable || attrs.isAllocatable;
          v.isPointer = v.isPointer || attrs.isPointer;
          v.isOptional = v.isOptional || attrs.isOptional;
          v.isValue = v.isValue || attrs.isValue;
          v.isExternal = v.isExternal || attrs.isExternal;
          if (attrs.intent) v.intent = attrs.intent;
          if (!v.declNode) v.declNode = idNode;
          if (initNode) v.writeCount++;

          const hasFixedDims =
            (dimsNode !== null &&
              dimsNode !== undefined &&
              !dimsNode.namedChildren.some((s) => s.children.some((c) => c.text === ":"))) ||
            (attrs.hasDimAttr && !attrs.isAllocatable);
          if (hasFixedDims) v.isFixedArray = true;

          if (initNode || attrs.isParam || v.intent === "in" || v.intent === "inout" || v.isFixedArray) {
            v.isInitialized = true;
          }
          if (v.isDummy && !v.intent) {
            v.isInitialized = true;
          }
          if (v.isDummy && v.intent === "out" && !initNode) {
            v.isInitialized = false;
          }

          if (scope.isPure && v.isDummy) {
            if (scope.kind === "FUNCTION" && v.intent !== "in" && !v.isValue) {
              emitNode(
                FortranErrorCode.PURE_PROCEDURE_VIOLATION,
                FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
                  scope.name,
                  `dummy argument '${vName}' of PURE function must have INTENT(IN) or VALUE`,
                ),
                idNode,
              );
            } else if (scope.kind === "SUBROUTINE" && !v.intent && !v.isValue) {
              emitNode(
                FortranErrorCode.PURE_PROCEDURE_VIOLATION,
                FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
                  scope.name,
                  `dummy argument '${vName}' of PURE subroutine must specify INTENT`,
                ),
                idNode,
              );
            }
          }

          scope.vars.set(vUpper, v);
        }
        return;
      }

      case "DimensionStatement":
      case "CodimensionStatement": {
        const declList = stmt.namedChildren.find((c) => c.type === "DeclaratorList");
        for (const decl of declList?.namedChildren ?? []) {
          if (decl.type !== "Declarator") continue;
          const idNode = decl.childForFieldName("name") ?? decl.children.find((c) => c.type === "IDENTIFIER");
          if (!idNode) continue;
          const vName = idNode.text.trim();
          const vUpper = vName.toUpperCase();
          const dimsNode = decl.childForFieldName("dimensions");
          if (dimsNode) checkDimensionList(dimsNode, vName, scope);
          const declDims = extractDimensionInfo(dimsNode);
          const v = scope.vars.get(vUpper) ?? createVarInfo(vName, idNode);
          if (declDims) v.dims = declDims;
          v.hasDimensionDecl = true;
          v.isFixedArray = true;
          v.isInitialized = true;
          scope.vars.set(vUpper, v);
        }
        return;
      }

      case "ParameterStatement": {
        const assignList = stmt.childForFieldName("assignments");
        for (const pa of assignList?.namedChildren ?? []) {
          const idNode = pa.childForFieldName("name") ?? pa.children.find((c) => c.type === "IDENTIFIER");
          const valNode = pa.childForFieldName("value");
          analyzeExpr(valNode, scope, { isInquiry: false });
          if (!idNode) continue;
          const vName = idNode.text.trim();
          const vUpper = vName.toUpperCase();
          const v = scope.vars.get(vUpper) ?? createVarInfo(vName, idNode);
          v.isParam = true;
          v.isInitialized = true;
          if (v.type.base === "UNKNOWN" && valNode) {
            v.type = inferExprType(valNode, scope);
          }
          scope.vars.set(vUpper, v);
        }
        return;
      }

      case "CommonStatement": {
        const nameNode = stmt.childForFieldName("name");
        const blockName = nameNode ? nameNode.text.trim().toUpperCase() : "BLANK_COMMON";
        const varList = stmt.childForFieldName("variables");
        const blockVars: Array<{ name: string; upper: string; declDims: FortranDimensionInfo | null }> = [];
        for (const decl of varList?.namedChildren ?? []) {
          const idNode =
            decl.type === "Declarator"
              ? (decl.childForFieldName("name") ?? decl.children.find((c) => c.type === "IDENTIFIER"))
              : decl;
          if (!idNode || idNode.type !== "IDENTIFIER") continue;
          const vName = idNode.text.trim();
          const vUpper = vName.toUpperCase();
          const declDims =
            decl.type === "Declarator" ? extractDimensionInfo(decl.childForFieldName("dimensions")) : null;
          const v = scope.vars.get(vUpper) ?? createVarInfo(vName, idNode);
          if (declDims && !v.dims) v.dims = declDims;
          v.isInCommon = true;
          v.isInitialized = true;
          scope.vars.set(vUpper, v);
          blockVars.push({ name: vName, upper: vUpper, declDims });
        }
        const entries = commonBlocks.get(blockName) ?? [];
        entries.push({ scope, vars: blockVars, node: stmt });
        commonBlocks.set(blockName, entries);
        return;
      }

      case "DataStatement": {
        for (const dSet of stmt.namedChildren) {
          if (dSet.type !== "DataStmtSet") continue;
          const targets = dSet.namedChildren.find((c) => c.type === "DataTargetList");
          const values = dSet.namedChildren.find((c) => c.type === "DataValueList");
          if (values) analyzeExpr(values, scope, { isInquiry: false });
          for (const tItem of targets?.namedChildren ?? []) {
            const tgt = tItem.namedChildren.find((c) => c.type === "Target");
            if (tgt) {
              const { baseNode } = extractTargetBase(tgt);
              if (baseNode && baseNode.type === "IDENTIFIER") {
                const v = lookupVar(scope, baseNode.text.trim().toUpperCase());
                if (v) {
                  v.isInitialized = true;
                  v.writeCount++;
                }
              }
            }
          }
        }
        return;
      }

      case "ExternalStatement":
      case "IntrinsicStatement": {
        const isExt = stmt.type === "ExternalStatement";
        const idList = stmt.namedChildren.find((c) => c.type === "IdentifierList");
        for (const idNode of idList?.children ?? []) {
          if (idNode.type !== "IDENTIFIER") continue;
          const v = scope.vars.get(idNode.text.trim().toUpperCase()) ?? createVarInfo(idNode.text.trim(), idNode);
          if (isExt) v.isExternal = true;
          v.isInitialized = true;
          scope.vars.set(v.upper, v);
        }
        return;
      }

      case "SaveStatement": {
        if (scope.isPure) {
          emitNode(
            FortranErrorCode.PURE_PROCEDURE_VIOLATION,
            FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
              scope.name,
              "SAVE statement is not allowed in PURE procedures",
            ),
            stmt,
          );
        }
        const idList = stmt.namedChildren.find((c) => c.type === "IdentifierList");
        for (const idNode of idList?.children ?? []) {
          if (idNode.type !== "IDENTIFIER") continue;
          const v = lookupVar(scope, idNode.text.trim().toUpperCase());
          if (v) v.isSave = true;
        }
        return;
      }

      case "AllocateStatement": {
        const items = stmt.childForFieldName("items");
        for (const rawItem of items?.namedChildren ?? []) {
          const argItem = rawItem.type === "ArgumentItem" ? (rawItem.namedChildren[0] ?? rawItem) : rawItem;
          if (argItem.type === "KeywordArgument") {
            const kwName = argItem.childForFieldName("name")?.text.trim().toUpperCase();
            const valNode = argItem.childForFieldName("value");
            if ((kwName === "STAT" || kwName === "ERRMSG") && valNode) {
              const idN = valNode.namedChildren.find((c) => c.type === "IDENTIFIER") ?? valNode;
              if (idN.type === "IDENTIFIER") {
                const v = lookupVar(scope, idN.text.trim().toUpperCase());
                if (v) {
                  v.isInitialized = true;
                  v.writeCount++;
                }
              }
            } else {
              analyzeExpr(valNode, scope, { isInquiry: false });
            }
            continue;
          }
          const arrCall = argItem.descendantsOfType("ArrayOrCallRef")[0];
          const directId = arrCall ? arrCall.childForFieldName("callee") : argItem.descendantsOfType("IDENTIFIER")[0];
          if (directId && directId.type === "IDENTIFIER") {
            const arrName = directId.text.trim();
            const v = lookupVar(scope, arrName.toUpperCase());
            if (!v) {
              if (scope.hasImplicitNone && !scope.hasWildcardExternalUse) {
                emitNode(
                  FortranErrorCode.UNDECLARED_VARIABLE,
                  FortranErrorCode.UNDECLARED_VARIABLE.message(arrName),
                  directId,
                );
              }
            } else {
              v.isInitialized = true;
              v.writeCount++;
            }
            if (arrCall) {
              const dims = arrCall.childForFieldName("arguments");
              if (dims) {
                for (const d of dims.namedChildren) {
                  const sub = d.namedChildren.find((c) => c.type === "SubscriptItem") ?? d;
                  if (sub.type === "SubscriptItem" && !sub.children.some((c) => c.text === ":")) {
                    const exprN = sub.namedChildren[0];
                    if (exprN) {
                      analyzeExpr(exprN, scope, { isInquiry: false });
                      const val = evalConstantNumber(exprN);
                      if (val !== null && val <= 0) {
                        emitNode(
                          FortranErrorCode.ARRAY_DIMENSION_UNDERFLOW,
                          FortranErrorCode.ARRAY_DIMENSION_UNDERFLOW.message(arrName, val),
                          sub,
                        );
                      }
                    }
                  } else {
                    analyzeExpr(sub, scope, { isInquiry: false });
                  }
                }
              }
            }
          }
        }
        return;
      }

      case "DeallocateStatement": {
        const items = stmt.childForFieldName("items");
        for (const rawItem of items?.namedChildren ?? []) {
          const argItem = rawItem.type === "ArgumentItem" ? (rawItem.namedChildren[0] ?? rawItem) : rawItem;
          if (argItem.type === "KeywordArgument") {
            analyzeExpr(argItem.childForFieldName("value"), scope, { isInquiry: false });
            continue;
          }
          const idN = argItem.descendantsOfType("IDENTIFIER")[0];
          if (idN) {
            const v = lookupVar(scope, idN.text.trim().toUpperCase());
            if (!v) {
              if (scope.hasImplicitNone && !scope.hasWildcardExternalUse) {
                emitNode(
                  FortranErrorCode.UNDECLARED_VARIABLE,
                  FortranErrorCode.UNDECLARED_VARIABLE.message(idN.text.trim()),
                  idN,
                );
              }
            } else {
              v.writeCount++;
            }
          }
        }
        return;
      }

      case "NullifyStatement": {
        const items = stmt.childForFieldName("items");
        for (const argItem of items?.namedChildren ?? []) {
          const idN = argItem.descendantsOfType("IDENTIFIER")[0];
          if (idN) {
            const v = lookupVar(scope, idN.text.trim().toUpperCase());
            if (v) {
              v.writeCount++;
              v.isInitialized = true;
            }
          }
        }
        return;
      }

      case "AssignmentStatement": {
        const targetNode = stmt.childForFieldName("target");
        const valueNode = stmt.childForFieldName("value");
        if (valueNode) analyzeExpr(valueNode, scope, { isInquiry: false });
        if (targetNode) analyzeTargetWrite(targetNode, scope);

        if (targetNode && valueNode) {
          const lhsType = inferExprType(targetNode, scope);
          const rhsType = inferExprType(valueNode, scope);
          if (!typesCompatibleForAssignment(lhsType, rhsType, scope)) {
            const genAssign = lookupGenericInterface(scope, "ASSIGNMENT(=)", globalGenericInterfaces);
            if (genAssign) {
              const candidates: ProcSignature[] = [
                ...genAssign.overloads,
                ...genAssign.procNames
                  .map((n) => lookupProc(scope, n, globalProcs))
                  .filter((p): p is ProcSignature => Boolean(p)),
              ];
              const matched = candidates.some((cand) => {
                if (cand.kind !== "SUBROUTINE" || cand.params.length !== 2) return false;
                const ft0 = cand.types.get(cand.params[0]!);
                const ft1 = cand.types.get(cand.params[1]!);
                return (
                  (!ft0 || typesMatchForArg(lhsType, ft0, scope)) && (!ft1 || typesMatchForArg(rhsType, ft1, scope))
                );
              });
              if (!matched) {
                emitNode(
                  FortranErrorCode.GENERIC_INTERFACE_NO_MATCH,
                  FortranErrorCode.GENERIC_INTERFACE_NO_MATCH.message(
                    "ASSIGNMENT(=)",
                    `no assignment overload matches (${formatTypeName(lhsType)}, ${formatTypeName(rhsType)})`,
                  ),
                  stmt,
                );
              }
            } else {
              emitNode(
                FortranErrorCode.TYPE_MISMATCH,
                FortranErrorCode.TYPE_MISMATCH.message(formatTypeName(lhsType), formatTypeName(rhsType)),
                stmt,
              );
            }
          }

          // M4094: whole-array shape conformance on assignment
          const lhsShape = inferExprShape(targetNode, scope);
          const rhsShape = inferExprShape(valueNode, scope);
          let emittedShapeMismatch = false;
          if (lhsShape !== null && rhsShape !== null) {
            if (
              (lhsShape.length === 0 && rhsShape.length > 0) ||
              (lhsShape.length > 0 && rhsShape.length > 0 && !shapesConform(lhsShape, rhsShape))
            ) {
              emitNode(
                FortranErrorCode.ARRAY_SHAPE_MISMATCH,
                FortranErrorCode.ARRAY_SHAPE_MISMATCH.message(formatShape(lhsShape), formatShape(rhsShape)),
                stmt,
              );
              emittedShapeMismatch = true;
            }
          }
          if (!emittedShapeMismatch) {
            const symLhs = lookupSymbolicShape(targetNode);
            const symRhs = lookupSymbolicShape(valueNode);
            if (
              symLhs &&
              symRhs &&
              symLhs.length > 0 &&
              symRhs.length > 0 &&
              symbolicShapesIncompatible(symLhs, symRhs)
            ) {
              emitNode(
                FortranErrorCode.ARRAY_SHAPE_MISMATCH,
                FortranErrorCode.ARRAY_SHAPE_MISMATCH.message(`(${symLhs.join(",")})`, `(${symRhs.join(",")})`),
                stmt,
              );
            }
          }

          // Track scalar procedural dependencies for M4076
          const { baseNode, isScalarIdent, isStateOrPort } = extractTargetBase(targetNode);
          if (isScalarIdent && !isStateOrPort && baseNode && baseNode.type === "IDENTIFIER") {
            const lhsUpper = baseNode.text.trim().toUpperCase();
            const deps = scope.dependencies.get(lhsUpper) ?? new Set<string>();
            if (!scope.depLocations.has(lhsUpper)) {
              scope.depLocations.set(lhsUpper, baseNode);
            }
            const rhsIds = new Set<string>();
            collectRhsIdents(valueNode, rhsIds);
            for (const rid of rhsIds) {
              if (rid !== lhsUpper) deps.add(rid);
            }
            scope.dependencies.set(lhsUpper, deps);
          }
        }
        return;
      }

      case "PointerAssignmentStatement": {
        const ptrNode = stmt.childForFieldName("pointer");
        const tgtNode = stmt.childForFieldName("target");
        if (tgtNode) analyzeExpr(tgtNode, scope, { isInquiry: true });
        if (ptrNode) analyzeTargetWrite(ptrNode, scope);
        return;
      }

      case "BlockIfStatement": {
        const condNode = stmt.childForFieldName("condition");
        if (condNode) {
          analyzeExpr(condNode, scope, { isInquiry: false });
          const ct = inferExprType(condNode, scope);
          if (ct.base !== "UNKNOWN" && ct.base !== "LOGICAL") {
            emitNode(
              FortranErrorCode.TYPE_MISMATCH,
              FortranErrorCode.TYPE_MISMATCH.message("LOGICAL", formatTypeName(ct)),
              condNode,
            );
          }
        }
        // Statements directly inside THEN branch
        const thenStmts: SyntaxNode[] = [];
        for (const c of stmt.namedChildren) {
          if (c.type === "Statement") thenStmts.push(c);
        }
        analyzeStatementList(thenStmts, scope, _inProcBody);
        for (const c of stmt.namedChildren) {
          if (c.type === "ElseIfClause") {
            const eiCond = c.childForFieldName("condition");
            if (eiCond) {
              analyzeExpr(eiCond, scope, { isInquiry: false });
              const ct = inferExprType(eiCond, scope);
              if (ct.base !== "UNKNOWN" && ct.base !== "LOGICAL") {
                emitNode(
                  FortranErrorCode.TYPE_MISMATCH,
                  FortranErrorCode.TYPE_MISMATCH.message("LOGICAL", formatTypeName(ct)),
                  eiCond,
                );
              }
            }
            analyzeStatementList(
              c.namedChildren.filter((x) => x.type === "Statement"),
              scope,
              _inProcBody,
            );
          } else if (c.type === "ElseClause") {
            analyzeStatementList(
              c.namedChildren.filter((x) => x.type === "Statement"),
              scope,
              _inProcBody,
            );
          }
        }
        return;
      }

      case "InlineIfStatement": {
        const condNode = stmt.childForFieldName("condition");
        if (condNode) {
          analyzeExpr(condNode, scope, { isInquiry: false });
          const ct = inferExprType(condNode, scope);
          if (ct.base !== "UNKNOWN" && ct.base !== "LOGICAL") {
            emitNode(
              FortranErrorCode.TYPE_MISMATCH,
              FortranErrorCode.TYPE_MISMATCH.message("LOGICAL", formatTypeName(ct)),
              condNode,
            );
          }
        }
        const actionNode = stmt.childForFieldName("action");
        const innerAction = actionNode?.namedChildren[0];
        if (innerAction) analyzeStatement(innerAction, scope, _inProcBody);
        return;
      }

      case "ArithmeticIfStatement": {
        analyzeExpr(stmt.childForFieldName("condition"), scope, { isInquiry: false });
        emitNode(FortranErrorCode.OBSOLETE_ARITHMETIC_IF, FortranErrorCode.OBSOLETE_ARITHMETIC_IF.message(), stmt);
        return;
      }

      case "SelectCaseStatement": {
        analyzeExpr(stmt.childForFieldName("selector"), scope, { isInquiry: false });
        for (const c of stmt.namedChildren) {
          if (c.type === "CaseClause") {
            const selList = c.namedChildren.find((x) => x.type === "CaseSelectorList");
            if (selList) analyzeExpr(selList, scope, { isInquiry: false });
            analyzeStatementList(
              c.namedChildren.filter((x) => x.type === "Statement"),
              scope,
              _inProcBody,
            );
          }
        }
        return;
      }

      case "SelectTypeStatement": {
        const selNode = stmt.childForFieldName("selector");
        let selVarName: string | null = null;
        let selVarIntent: VarInfo["intent"];
        let baseSelType: FortranType = { base: "UNKNOWN" };

        if (selNode?.type === "AssociateItem") {
          const aliasNode = selNode.childForFieldName("alias");
          const exprNode = selNode.childForFieldName("selector");
          if (exprNode) {
            analyzeExpr(exprNode, scope, { isInquiry: false });
            baseSelType = inferExprType(exprNode, scope);
          }
          if (aliasNode) selVarName = aliasNode.text.trim();
        } else if (selNode) {
          analyzeExpr(selNode, scope, { isInquiry: false });
          baseSelType = inferExprType(selNode, scope);
          let cur: SyntaxNode | null = selNode;
          while (cur && (cur.type === "Expression" || cur.type === "PrimaryExpression" || cur.type === "Target")) {
            cur = cur.namedChildren[0] ?? null;
          }
          if (cur?.type === "IDENTIFIER") {
            selVarName = cur.text.trim();
            selVarIntent = lookupVar(scope, selVarName.toUpperCase())?.intent;
          }
        }

        for (const c of stmt.namedChildren) {
          if (c.type !== "TypeGuardClause") continue;
          const clauseScope = makeScope("BLOCK", `${scope.name}_select_type`, scope.isPure, scope);
          if (selVarName) {
            const guardNode = c.childForFieldName("guardType");
            let narrowedType: FortranType = baseSelType;
            if (c.children.some((x) => x.type === "TYPE_IS_KW") && guardNode) {
              if (guardNode.type === "IDENTIFIER") {
                narrowedType = {
                  base: "DERIVED",
                  derivedName: guardNode.text.trim().toUpperCase(),
                  isPolymorphic: false,
                };
              } else {
                const ts = guardNode.children.find((x) => x.type === "TYPE_SPECIFIER") ?? guardNode;
                narrowedType = parseTypeSpecifierNode(ts);
              }
            } else if (c.children.some((x) => x.type === "CLASS_IS_KW") && guardNode) {
              narrowedType = { base: "DERIVED", derivedName: guardNode.text.trim().toUpperCase(), isPolymorphic: true };
            }
            const sv = createVarInfo(selVarName, null);
            sv.type = narrowedType;
            sv.intent = selVarIntent;
            sv.isInitialized = true;
            sv.readCount = 1;
            clauseScope.vars.set(sv.upper, sv);
          }
          analyzeStatementList(
            c.namedChildren.filter((x) => x.type === "Statement"),
            clauseScope,
            _inProcBody,
          );
          finishUnitScope(clauseScope);
        }
        return;
      }

      case "DoStatement":
      case "LabeledDoStatement": {
        const varNode = stmt.children.find((c) => c.type === "IDENTIFIER") ?? null;
        const startNode = stmt.childForFieldName("start");
        const endNode = stmt.childForFieldName("end");
        const stepNode = stmt.childForFieldName("step");
        if (startNode) analyzeExpr(startNode, scope, { isInquiry: false });
        if (endNode) analyzeExpr(endNode, scope, { isInquiry: false });
        if (stepNode) analyzeExpr(stepNode, scope, { isInquiry: false });

        let pushedVar: string | null = null;
        if (varNode) {
          const vName = varNode.text.trim();
          const vUpper = vName.toUpperCase();
          const v = lookupVar(scope, vUpper);
          if (!v) {
            if (scope.hasImplicitNone && !scope.hasWildcardExternalUse) {
              emitNode(
                FortranErrorCode.UNDECLARED_VARIABLE,
                FortranErrorCode.UNDECLARED_VARIABLE.message(vName),
                varNode,
              );
            }
          } else {
            if (v.type.base === "REAL") {
              emitNode(
                FortranErrorCode.OBSOLETE_REAL_DO_VAR,
                FortranErrorCode.OBSOLETE_REAL_DO_VAR.message(vName),
                varNode,
              );
            }
            if (v.intent === "in" || v.isParam) {
              emitNode(
                FortranErrorCode.INTENT_IN_MUTATION,
                FortranErrorCode.INTENT_IN_MUTATION.message(vName),
                varNode,
              );
            }
            v.isInitialized = true;
            v.writeCount++;
            v.readCount++;
          }
          pushedVar = vUpper;
          scope.activeDoVars.push(pushedVar);
        }

        analyzeStatementList(
          stmt.namedChildren.filter((c) => c.type === "Statement"),
          scope,
          _inProcBody,
        );
        if (pushedVar) scope.activeDoVars.pop();
        return;
      }

      case "DoWhileStatement": {
        const condNode = stmt.childForFieldName("condition");
        if (condNode) analyzeExpr(condNode, scope, { isInquiry: false });
        analyzeStatementList(
          stmt.namedChildren.filter((c) => c.type === "Statement"),
          scope,
          _inProcBody,
        );
        return;
      }

      case "DoConcurrentStatement": {
        const header = stmt.childForFieldName("header");
        const dcScope = makeScope("BLOCK", `${scope.name}_do_concurrent`, scope.isPure, scope);
        dcScope.inDoConcurrent = true;
        dcScope.activeDoVars = [...scope.activeDoVars];

        if (header) {
          for (const c of header.namedChildren) {
            if (c.type === "ForallTriplet") {
              const vNode = c.childForFieldName("var");
              if (vNode) {
                const vName = vNode.text.trim();
                const vu = vName.toUpperCase();
                const tmp = createVarInfo(vName, vNode);
                tmp.type = { base: "INTEGER", byteSize: 4 };
                tmp.isInitialized = true;
                tmp.readCount = 1;
                tmp.writeCount = 1;
                dcScope.vars.set(vu, tmp);
                dcScope.activeDoVars.push(vu);
                const outerV = lookupVar(scope, vu);
                if (outerV) {
                  outerV.isInitialized = true;
                  outerV.readCount++;
                  outerV.writeCount++;
                }
              }
              analyzeExpr(c.childForFieldName("start"), scope, { isInquiry: false });
              analyzeExpr(c.childForFieldName("end"), scope, { isInquiry: false });
              analyzeExpr(c.childForFieldName("stride"), scope, { isInquiry: false });
            } else {
              analyzeExpr(c, dcScope, { isInquiry: false });
            }
          }
        }

        analyzeStatementList(
          stmt.namedChildren.filter((c) => c.type === "Statement"),
          dcScope,
          _inProcBody,
        );
        finishUnitScope(dcScope);
        return;
      }

      case "WhereStatement": {
        analyzeExpr(stmt.childForFieldName("mask"), scope, { isInquiry: false });
        const body = stmt.namedChildren.find((c) => c.type === "WhereBlockBody");
        if (body) {
          analyzeStatementList(
            body.namedChildren.filter((c) => c.type === "Statement"),
            scope,
            _inProcBody,
          );
          const ew = body.namedChildren.find((c) => c.type === "ElsewhereClause");
          if (ew) {
            for (const c of ew.namedChildren) {
              if (c.type === "Expression") analyzeExpr(c, scope, { isInquiry: false });
            }
            analyzeStatementList(
              ew.namedChildren.filter((c) => c.type === "Statement"),
              scope,
              _inProcBody,
            );
          }
        } else {
          const assign = stmt.namedChildren.find((c) => c.type === "AssignmentStatement");
          if (assign) analyzeStatement(assign, scope, _inProcBody);
        }
        return;
      }

      case "ForallStatement": {
        const header = stmt.namedChildren.find((c) => c.type === "ForallHeader");
        const tripletVars: string[] = [];
        if (header) {
          for (const c of header.namedChildren) {
            if (c.type === "ForallTriplet") {
              const vNode = c.childForFieldName("var");
              if (vNode) {
                const vu = vNode.text.trim().toUpperCase();
                if (!scope.vars.has(vu)) {
                  const tmp = createVarInfo(vNode.text.trim(), vNode);
                  tmp.type = { base: "INTEGER" };
                  tmp.isInitialized = true;
                  tmp.readCount = 1;
                  tmp.writeCount = 1;
                  scope.vars.set(vu, tmp);
                  tripletVars.push(vu);
                }
              }
              analyzeExpr(c.childForFieldName("start"), scope, { isInquiry: false });
              analyzeExpr(c.childForFieldName("end"), scope, { isInquiry: false });
              analyzeExpr(c.childForFieldName("stride"), scope, { isInquiry: false });
            } else {
              analyzeExpr(c, scope, { isInquiry: false });
            }
          }
        }
        const body = stmt.namedChildren.find((c) => c.type === "ForallBlockBody");
        if (body) {
          analyzeStatementList(
            body.namedChildren.filter((c) => c.type === "Statement"),
            scope,
            _inProcBody,
          );
        } else {
          const assign = stmt.namedChildren.find((c) => c.type === "AssignmentStatement");
          if (assign) analyzeStatement(assign, scope, _inProcBody);
        }
        return;
      }

      case "BlockStatement": {
        const childScope = makeScope("BLOCK", `${scope.name}_block`, scope.isPure, scope);
        analyzeStatementList(
          stmt.namedChildren.filter((c) => c.type === "Statement"),
          childScope,
          _inProcBody,
        );
        finishUnitScope(childScope);
        return;
      }

      case "AssociateStatement": {
        const childScope = makeScope("BLOCK", `${scope.name}_assoc`, scope.isPure, scope);
        for (const item of stmt.namedChildren) {
          if (item.type !== "AssociateItem") continue;
          const aliasNode = item.childForFieldName("alias");
          const selNode = item.childForFieldName("selector");
          if (selNode) analyzeExpr(selNode, scope, { isInquiry: false });
          if (aliasNode) {
            const av = createVarInfo(aliasNode.text.trim(), aliasNode);
            av.type = inferExprType(selNode, scope);
            av.isInitialized = true;
            av.readCount = 1;
            childScope.vars.set(av.upper, av);
          }
        }
        analyzeStatementList(
          stmt.namedChildren.filter((c) => c.type === "Statement"),
          childScope,
          _inProcBody,
        );
        return;
      }

      case "CallStatement": {
        const subNode = stmt.childForFieldName("subroutine");
        const argList = stmt.childForFieldName("arguments");
        const argItems = argList ? argList.namedChildren : [];
        let subName = "";
        let calleeSig: ProcSignature | undefined;
        let pureCheckSig: ProcSignature | undefined;

        if (subNode?.type === "ComponentRef") {
          validateComponentRef(subNode, scope, false, { isInquiry: false, isCallCallee: true });
          const tbRes = validateTypeBoundCall(stmt, subNode, argItems, "SUBROUTINE", scope);
          calleeSig = tbRes.effectiveSig;
          pureCheckSig = tbRes.rawSig;
          subName = tbRes.rawSig?.name ?? subNode.childForFieldName("member")?.text.trim() ?? "";

          // Check INTENT(OUT/INOUT) on passed-object receiver
          if (tbRes.rawSig && tbRes.method && !tbRes.method.isNoPass) {
            const passParam = tbRes.method.passArg ?? tbRes.rawSig.params[0];
            const passIntent = passParam ? tbRes.rawSig.intents.get(passParam) : undefined;
            const objNode = subNode.childForFieldName("object");
            if (objNode && (passIntent === "out" || passIntent === "inout")) {
              const { baseNode, isScalarIdent } = extractTargetBase(objNode);
              if (isScalarIdent && baseNode?.type === "IDENTIFIER") {
                const ov = lookupVar(scope, baseNode.text.trim().toUpperCase());
                if (ov) {
                  if (ov.intent === "in" || ov.isParam) {
                    emitNode(
                      FortranErrorCode.INTENT_IN_MUTATION,
                      FortranErrorCode.INTENT_IN_MUTATION.message(baseNode.text.trim()),
                      baseNode,
                    );
                  }
                  ov.writeCount++;
                  ov.isInitialized = true;
                }
              }
            }
          }
        } else {
          subName = subNode?.type === "IDENTIFIER" ? subNode.text.trim() : "";
          calleeSig = subName ? validateProcedureCall(stmt, subName, argItems, "SUBROUTINE", scope) : undefined;
          pureCheckSig = calleeSig;
        }

        if (pureCheckSig && !pureCheckSig.isPure) {
          if (scope.isPure) {
            emitNode(
              FortranErrorCode.PURE_PROCEDURE_VIOLATION,
              FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(scope.name, `calls non-pure subroutine '${subName}'`),
              stmt,
            );
          }
          if (scope.inDoConcurrent) {
            emitNode(
              FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT,
              FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT.message(`call to non-pure subroutine '${subName}'`),
              stmt,
            );
          }
        }

        for (let idx = 0; idx < argItems.length; idx++) {
          const rawItem = argItems[idx]!;
          const item = rawItem.type === "ArgumentItem" ? (rawItem.namedChildren[0] ?? rawItem) : rawItem;
          let formalName: string | undefined;
          let valueNode: SyntaxNode | null = item;

          if (item.type === "KeywordArgument") {
            formalName = item.childForFieldName("name")?.text.trim().toUpperCase();
            valueNode = item.childForFieldName("value");
          } else {
            formalName = calleeSig?.params[idx];
          }

          const formalIntent = formalName ? calleeSig?.intents.get(formalName) : undefined;
          // Unwrap ArgumentItem -> SubscriptItem -> Expression -> PrimaryExpression -> IDENTIFIER
          let argIdNode: SyntaxNode | null = null;
          if (valueNode) {
            let cur: SyntaxNode | null = valueNode;
            while (
              cur &&
              (cur.type === "ArgumentItem" ||
                cur.type === "SubscriptItem" ||
                cur.type === "Expression" ||
                cur.type === "PrimaryExpression")
            ) {
              if (cur.type === "SubscriptItem" && cur.children.some((c) => c.text === ":")) {
                cur = null;
                break;
              }
              cur = cur.namedChildren[0] ?? null;
            }
            if (cur && cur.type === "IDENTIFIER") argIdNode = cur;
          }

          if (argIdNode) {
            const argName = argIdNode.text.trim();
            const argUpper = argName.toUpperCase();
            const v = lookupVar(scope, argUpper);

            if (!v) {
              if (scope.hasImplicitNone && !scope.hasWildcardExternalUse && !BUILTIN_ENV_CONSTANTS.has(argUpper)) {
                emitNode(
                  FortranErrorCode.UNDECLARED_VARIABLE,
                  FortranErrorCode.UNDECLARED_VARIABLE.message(argName),
                  argIdNode,
                );
              }
              continue;
            }

            if (formalIntent === "out" || formalIntent === "inout") {
              if (v.intent === "in" || v.isParam) {
                emitNode(
                  FortranErrorCode.INTENT_IN_MUTATION,
                  FortranErrorCode.INTENT_IN_MUTATION.message(argName),
                  argIdNode,
                );
              }
              if (scope.activeDoVars.includes(argUpper)) {
                emitNode(
                  FortranErrorCode.DO_LOOP_INDEX_MUTATION,
                  FortranErrorCode.DO_LOOP_INDEX_MUTATION.message(argName),
                  argIdNode,
                );
              }
              if (formalIntent === "inout") v.readCount++;
              v.writeCount++;
              v.isInitialized = true;
            } else if (formalIntent === "in") {
              v.readCount++;
              if (
                !v.isInitialized &&
                !v.isFromUse &&
                !v.isHostAssociated &&
                !v.isInCommon &&
                !hasFormalFact(formalFacts?.definitelyInitialized, argName) &&
                (!v.isDummy || v.intent === "out")
              ) {
                emitNode(
                  FortranErrorCode.UNINITIALIZED_VARIABLE,
                  FortranErrorCode.UNINITIALIZED_VARIABLE.message(argName),
                  argIdNode,
                );
                v.isInitialized = true;
              }
            } else {
              // Unknown callee intent: mark potentially initialized and referenced
              v.readCount++;
              v.writeCount++;
              v.isInitialized = true;
            }
          } else if (valueNode) {
            analyzeExpr(valueNode, scope, { isInquiry: false });
          }
        }
        return;
      }

      case "PrintStatement": {
        if (scope.isPure) {
          emitNode(
            FortranErrorCode.PURE_PROCEDURE_VIOLATION,
            FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
              scope.name,
              "PRINT I/O statement is not allowed in PURE procedures",
            ),
            stmt,
          );
        }
        if (scope.inDoConcurrent) {
          emitNode(
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT,
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT.message("PRINT I/O statement"),
            stmt,
          );
        }
        for (const c of stmt.namedChildren) {
          if (c.type === "Expression") analyzeExpr(c, scope, { isInquiry: false });
        }
        return;
      }

      case "WriteStatement": {
        const ioList = stmt.namedChildren.find((c) => c.type === "IoControlList");
        const exprList = stmt.namedChildren.find((c) => c.type === "ExpressionList");
        if (ioList) {
          for (const item of ioList.namedChildren) {
            for (const c of item.namedChildren) {
              if (c.type === "Expression") analyzeExpr(c, scope, { isInquiry: false });
            }
          }
        }
        if (exprList) {
          analyzeExpr(exprList, scope, { isInquiry: false });
        }
        let isInternalCharWrite = false;
        const firstItem = ioList?.namedChildren[0];
        const firstExpr = firstItem?.namedChildren.find((c) => c.type === "Expression");
        if (firstExpr && inferExprType(firstExpr, scope).base === "CHARACTER") {
          isInternalCharWrite = true;
        }
        if (!isInternalCharWrite) {
          if (scope.isPure) {
            emitNode(
              FortranErrorCode.PURE_PROCEDURE_VIOLATION,
              FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
                scope.name,
                "external WRITE I/O is not allowed in PURE procedures",
              ),
              stmt,
            );
          }
          if (scope.inDoConcurrent) {
            emitNode(
              FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT,
              FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT.message("external WRITE I/O statement"),
              stmt,
            );
          }
        }
        return;
      }

      case "ReadStatement": {
        if (scope.isPure) {
          emitNode(
            FortranErrorCode.PURE_PROCEDURE_VIOLATION,
            FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
              scope.name,
              "READ I/O statement is not allowed in PURE procedures",
            ),
            stmt,
          );
        }
        if (scope.inDoConcurrent) {
          emitNode(
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT,
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT.message("READ I/O statement"),
            stmt,
          );
        }
        const ioList = stmt.namedChildren.find((c) => c.type === "IoControlList");
        const exprList = stmt.namedChildren.find((c) => c.type === "ExpressionList");
        if (ioList) {
          for (const item of ioList.namedChildren) {
            for (const c of item.namedChildren) {
              if (c.type === "Expression") analyzeExpr(c, scope, { isInquiry: false });
            }
          }
        }
        const targetExprs = exprList
          ? exprList.namedChildren
          : stmt.namedChildren.filter((c) => c.type === "Expression");
        for (const te of targetExprs) {
          const { baseNode } = extractTargetBase(te.namedChildren[0]?.namedChildren[0] ?? te);
          if (baseNode && baseNode.type === "IDENTIFIER") {
            const v = lookupVar(scope, baseNode.text.trim().toUpperCase());
            if (!v) {
              if (scope.hasImplicitNone && !scope.hasWildcardExternalUse) {
                emitNode(
                  FortranErrorCode.UNDECLARED_VARIABLE,
                  FortranErrorCode.UNDECLARED_VARIABLE.message(baseNode.text.trim()),
                  baseNode,
                );
              }
            } else {
              if (v.intent === "in" || v.isParam) {
                emitNode(
                  FortranErrorCode.INTENT_IN_MUTATION,
                  FortranErrorCode.INTENT_IN_MUTATION.message(baseNode.text.trim()),
                  baseNode,
                );
              }
              v.writeCount++;
              v.isInitialized = true;
            }
          } else {
            analyzeExpr(te, scope, { isInquiry: false });
          }
        }
        return;
      }

      case "OpenStatement":
      case "CloseStatement": {
        if (scope.isPure) {
          emitNode(
            FortranErrorCode.PURE_PROCEDURE_VIOLATION,
            FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
              scope.name,
              `${stmt.type === "OpenStatement" ? "OPEN" : "CLOSE"} is not allowed in PURE procedures`,
            ),
            stmt,
          );
        }
        if (scope.inDoConcurrent) {
          emitNode(
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT,
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT.message(
              `${stmt.type === "OpenStatement" ? "OPEN" : "CLOSE"} statement`,
            ),
            stmt,
          );
        }
        const argList = stmt.childForFieldName("arguments");
        if (argList) {
          for (const item of argList.namedChildren) {
            if (item.type === "KeywordArgument") {
              analyzeExpr(item.childForFieldName("value"), scope, { isInquiry: false });
            } else {
              analyzeExpr(item, scope, { isInquiry: false });
            }
          }
        }
        return;
      }

      case "ReturnStatement": {
        if (scope.inDoConcurrent) {
          emitNode(
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT,
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT.message("RETURN statement"),
            stmt,
          );
        }
        return;
      }

      case "StopStatement": {
        if (scope.isPure) {
          emitNode(
            FortranErrorCode.PURE_PROCEDURE_VIOLATION,
            FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
              scope.name,
              "STOP statement is not allowed in PURE procedures",
            ),
            stmt,
          );
        }
        if (scope.inDoConcurrent) {
          emitNode(
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT,
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT.message("STOP statement"),
            stmt,
          );
        }
        return;
      }

      case "PauseStatement": {
        if (scope.isPure) {
          emitNode(
            FortranErrorCode.PURE_PROCEDURE_VIOLATION,
            FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
              scope.name,
              "PAUSE statement is not allowed in PURE procedures",
            ),
            stmt,
          );
        }
        if (scope.inDoConcurrent) {
          emitNode(
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT,
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT.message("PAUSE statement"),
            stmt,
          );
        }
        emitNode(FortranErrorCode.OBSOLETE_FEATURE, FortranErrorCode.OBSOLETE_FEATURE.message("PAUSE"), stmt);
        return;
      }

      case "SyncAllStatement":
      case "SyncImagesStatement":
      case "SyncMemoryStatement": {
        if (scope.isPure) {
          emitNode(
            FortranErrorCode.PURE_PROCEDURE_VIOLATION,
            FortranErrorCode.PURE_PROCEDURE_VIOLATION.message(
              scope.name,
              "image control SYNC statement is not allowed in PURE procedures",
            ),
            stmt,
          );
        }
        if (scope.inDoConcurrent) {
          emitNode(
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT,
            FortranErrorCode.DO_CONCURRENT_SIDE_EFFECT.message("image control SYNC statement"),
            stmt,
          );
        }
        const statsNode = stmt.childForFieldName("stats") ?? stmt.childForFieldName("images");
        for (const rawItem of statsNode?.namedChildren ?? []) {
          const item = rawItem.type === "ArgumentItem" ? (rawItem.namedChildren[0] ?? rawItem) : rawItem;
          if (item.type === "KeywordArgument") {
            const kw = item.childForFieldName("name")?.text.trim().toUpperCase();
            const valN = item.childForFieldName("value");
            if ((kw === "STAT" || kw === "ERRMSG") && valN) {
              const idN = valN.descendantsOfType("IDENTIFIER")[0];
              if (idN) {
                const v = lookupVar(scope, idN.text.trim().toUpperCase());
                if (v) {
                  v.isInitialized = true;
                  v.writeCount++;
                }
              }
            } else {
              analyzeExpr(valN, scope, { isInquiry: false });
            }
          } else {
            analyzeExpr(item, scope, { isInquiry: false });
          }
        }
        return;
      }

      case "GotoStatement": {
        if (stmt.childForFieldName("labels")) {
          analyzeExpr(stmt.childForFieldName("expr"), scope, { isInquiry: false });
          emitNode(FortranErrorCode.OBSOLETE_FEATURE, FortranErrorCode.OBSOLETE_FEATURE.message("computed GOTO"), stmt);
        }
        return;
      }

      default:
        return;
    }
  };

  const finishUnitScope = (scope: UnitScope): void => {
    // M4076: Procedural algebraic cycles
    for (const [varA, depsA] of scope.dependencies.entries()) {
      for (const varB of depsA) {
        if (scope.dependencies.has(varB) && scope.dependencies.get(varB)!.has(varA)) {
          if (varA < varB) {
            const locNode = scope.depLocations.get(varA) ?? scope.depLocations.get(varB);
            if (locNode) {
              emitNode(
                FortranErrorCode.PROCEDURAL_ALGEBRAIC_LOOP,
                FortranErrorCode.PROCEDURAL_ALGEBRAIC_LOOP.message(`${varA} <-> ${varB}`),
                locNode,
              );
            }
          }
        }
      }
    }

    // M4098: FUNCTION body never assigns its function name or RESULT(r) variable
    if (scope.kind === "FUNCTION" && scope.resultVarUpper) {
      const rv = scope.vars.get(scope.resultVarUpper);
      if (rv && rv.writeCount === 0 && rv.declNode) {
        emitNode(
          FortranErrorCode.MISSING_FUNCTION_RESULT,
          FortranErrorCode.MISSING_FUNCTION_RESULT.message(scope.name, rv.name),
          rv.declNode,
        );
      }
    }

    // M4087 & M4091: per-unit unused locals and unassigned INTENT(OUT) dummy args
    if (scope.kind === "SUBROUTINE" || scope.kind === "FUNCTION" || scope.kind === "PROGRAM") {
      for (const v of scope.vars.values()) {
        if (v.isFromUse || v.isHostAssociated || v.isParam || v.isExternal || v.isInCommon) continue;
        if (v.isFunctionResult || (scope.resultVarUpper && v.upper === scope.resultVarUpper)) continue;
        if (!v.declNode) continue;

        if (v.isDummy && v.intent === "out" && v.writeCount === 0) {
          if (!hasFormalFact(formalFacts?.definitelyAssignedOut, v.name)) {
            emitNode(
              FortranErrorCode.INTENT_OUT_UNASSIGNED,
              FortranErrorCode.INTENT_OUT_UNASSIGNED.message(v.name),
              v.declNode,
            );
          }
        } else if (!v.isDummy && v.hasTypeDecl && v.readCount === 0 && v.writeCount === 0) {
          emitNode(FortranErrorCode.UNUSED_VARIABLE, FortranErrorCode.UNUSED_VARIABLE.message(v.name), v.declNode);
        }
      }
    }
  };

  const checkBindCProcedure = (unitNode: SyntaxNode): void => {
    const nameNode = unitNode.childForFieldName("name") ?? unitNode.children.find((c) => c.type === "IDENTIFIER");
    const procName = nameNode?.text.trim() ?? "PROCEDURE";
    const paramList =
      unitNode.childForFieldName("parameters") ?? unitNode.namedChildren.find((c) => c.type === "ParameterList");
    const dummyUppers = new Set<string>();
    for (const p of paramList?.children ?? []) {
      if (p.type === "IDENTIFIER") dummyUppers.add(p.text.trim().toUpperCase());
    }
    const resNode = extractResultVarNode(unitNode);
    const resUpper =
      unitNode.type === "FunctionDeclaration"
        ? (resNode?.text.trim().toUpperCase() ?? procName.toUpperCase())
        : undefined;

    for (const child of unitNode.namedChildren) {
      const stmt = unwrapStatement(child);
      if (!stmt || stmt.type !== "DeclarationStatement") continue;
      const attrs = extractDeclarationAttributes(stmt);
      const declList =
        stmt.childForFieldName("declarators") ?? stmt.namedChildren.find((c) => c.type === "DeclaratorList");
      for (const decl of declList?.namedChildren ?? []) {
        if (decl.type !== "Declarator") continue;
        const idNode = decl.childForFieldName("name") ?? decl.children.find((c) => c.type === "IDENTIFIER");
        if (!idNode) continue;
        const vName = idNode.text.trim();
        const vUpper = vName.toUpperCase();
        if (!dummyUppers.has(vUpper) && vUpper !== resUpper) continue;
        const declLen = getDeclaratorCharLength(decl, attrs.varType);
        const isAssumedChar = attrs.isAssumedLengthChar || declLen.isAssumedLengthChar;
        if (attrs.isAllocatable) {
          emitNode(
            FortranErrorCode.BIND_C_INTEROPERABILITY,
            FortranErrorCode.BIND_C_INTEROPERABILITY.message(
              vName,
              procName,
              "ALLOCATABLE dummy argument is not C interoperable",
            ),
            idNode,
          );
        }
        if (attrs.isPointer) {
          emitNode(
            FortranErrorCode.BIND_C_INTEROPERABILITY,
            FortranErrorCode.BIND_C_INTEROPERABILITY.message(
              vName,
              procName,
              "POINTER dummy argument is not C interoperable",
            ),
            idNode,
          );
        }
        if (isAssumedChar) {
          emitNode(
            FortranErrorCode.BIND_C_INTEROPERABILITY,
            FortranErrorCode.BIND_C_INTEROPERABILITY.message(
              vName,
              procName,
              "assumed-length CHARACTER(*) argument is not C interoperable",
            ),
            idNode,
          );
        }
        if (attrs.varType.base === "DERIVED" && attrs.varType.isPolymorphic) {
          emitNode(
            FortranErrorCode.BIND_C_INTEROPERABILITY,
            FortranErrorCode.BIND_C_INTEROPERABILITY.message(
              vName,
              procName,
              "polymorphic CLASS argument is not C interoperable",
            ),
            idNode,
          );
        }
      }
    }
  };

  const analyzeProgramUnit = (unitNode: SyntaxNode, parentScope: UnitScope | null): void => {
    const kindMap: Record<string, UnitScope["kind"]> = {
      ProgramDeclaration: "PROGRAM",
      ModuleDeclaration: "MODULE",
      SubmoduleDeclaration: "MODULE",
      SubroutineDeclaration: "SUBROUTINE",
      FunctionDeclaration: "FUNCTION",
      SeparateModuleSubprogram: "SUBROUTINE",
    };
    const unitKind = kindMap[unitNode.type];
    if (!unitKind) return;

    const nameNode = unitNode.childForFieldName("name") ?? unitNode.children.find((c) => c.type === "IDENTIFIER");
    const unitName = nameNode?.text.trim() ?? "MAIN";
    const { isPure, isBindC, returnType } = getHeaderPrefixes(unitNode);

    // M4080: Check unit start vs end identifier mismatch using CST fields
    const { endNameNode } = extractUnitEndNameNode(unitNode);
    if (nameNode && endNameNode && nameNode.text.trim().toUpperCase() !== endNameNode.text.trim().toUpperCase()) {
      emitNode(
        FortranErrorCode.IDENTIFIER_MISMATCH,
        FortranErrorCode.IDENTIFIER_MISMATCH.message(
          unitNode.type === "SubmoduleDeclaration"
            ? "submodule"
            : unitNode.type === "SeparateModuleSubprogram"
              ? "procedure"
              : unitKind.toLowerCase(),
          nameNode.text.trim(),
          endNameNode.text.trim(),
        ),
        endNameNode,
      );
    }

    // M4101: non-polymorphic ABSTRACT function return type in header
    if (returnType.base === "DERIVED" && !returnType.isPolymorphic && returnType.derivedName && parentScope) {
      const tm = lookupTypeMeta(parentScope, returnType.derivedName);
      if (tm?.isAbstract) {
        emitNode(
          FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR,
          FortranErrorCode.TYPE_BOUND_PROCEDURE_ERROR.message(
            tm.name,
            `function '${unitName}' cannot have non-polymorphic ABSTRACT return type '${tm.name}'`,
          ),
          unitNode,
        );
      }
    }

    // For SubmoduleDeclaration, attach ancestor module symbols in a virtual parent scope
    let effectiveParent = parentScope;
    if (unitNode.type === "SubmoduleDeclaration") {
      const parentIdNode = unitNode.namedChildren.find((c) => c.type === "ParentIdentifier");
      const ancestorName = parentIdNode?.childForFieldName("ancestor")?.text.trim().toUpperCase();
      const ancestorMod = ancestorName ? modules.get(ancestorName) : undefined;
      if (ancestorMod) {
        const modHostScope = makeScope("MODULE", ancestorMod.name, false, parentScope);
        modHostScope.hasImplicitNone = ancestorMod.hasImplicitNone;
        for (const [k, mv] of ancestorMod.vars.entries()) {
          modHostScope.vars.set(k, { ...mv, isHostAssociated: true });
        }
        for (const [k, mp] of ancestorMod.procs.entries()) modHostScope.usedProcs.set(k, mp);
        for (const [k, ip] of ancestorMod.interfaceProcs.entries()) modHostScope.interfaceProcs.set(k, ip);
        for (const [k, g] of ancestorMod.genericInterfaces.entries()) modHostScope.genericInterfaces.set(k, g);
        for (const [k, dt] of ancestorMod.derivedTypes.entries()) modHostScope.derivedTypes.set(k, dt);
        if (ancestorMod.typeMetadata) {
          for (const [k, tm] of ancestorMod.typeMetadata.entries()) modHostScope.typeMetadata.set(k, tm);
        }
        effectiveParent = modHostScope;
      }
    }

    // For SeparateModuleSubprogram (`MODULE PROCEDURE foo`), inherit signature from ancestor module interface
    let inheritedSig: ProcSignature | undefined;
    if (unitNode.type === "SeparateModuleSubprogram" && effectiveParent) {
      inheritedSig = lookupProc(effectiveParent, unitName.toUpperCase(), globalProcs);
    }

    const effectiveKind = inheritedSig ? inheritedSig.kind : unitKind;
    const effectiveIsPure = isPure || Boolean(inheritedSig?.isPure);
    const unitScope = makeScope(effectiveKind, unitName, effectiveIsPure, effectiveParent);

    if (inheritedSig) {
      for (const pUpper of inheritedSig.params) {
        const v = createVarInfo(pUpper, null);
        v.isDummy = true;
        v.isInitialized = true;
        v.hasTypeDecl = true;
        v.type = inheritedSig.types.get(pUpper) ?? { base: "UNKNOWN" };
        v.intent = inheritedSig.intents.get(pUpper);
        v.dims = inheritedSig.dims.get(pUpper) ?? null;
        if (inheritedSig.optionalParams?.has(pUpper)) v.isOptional = true;
        unitScope.vars.set(pUpper, v);
      }
      if (inheritedSig.kind === "FUNCTION") {
        const resUpper = inheritedSig.resultVar ?? unitName.toUpperCase();
        unitScope.resultVarUpper = resUpper;
        const rv = createVarInfo(resUpper, nameNode ?? null);
        rv.type = inheritedSig.returnType;
        rv.isFunctionResult = true;
        rv.isInitialized = true;
        unitScope.vars.set(resUpper, rv);
      }
    }

    // Register parameters
    const paramList =
      unitNode.childForFieldName("parameters") ?? unitNode.namedChildren.find((c) => c.type === "ParameterList");
    if (paramList) {
      for (const p of paramList.children) {
        if (p.type !== "IDENTIFIER") continue;
        const v = createVarInfo(p.text.trim(), p);
        v.isDummy = true;
        v.isInitialized = true;
        unitScope.vars.set(v.upper, v);
      }
    }

    if (unitKind === "FUNCTION") {
      const resNode = extractResultVarNode(unitNode);
      const resName = resNode ? resNode.text.trim() : unitName;
      unitScope.resultVarUpper = resName.toUpperCase();
      const rv = createVarInfo(resName, resNode ?? nameNode ?? null);
      rv.type = returnType;
      rv.isFunctionResult = true;
      rv.isInitialized = true;
      unitScope.vars.set(rv.upper, rv);
      // Also allow the function name itself (for recursive calls)
      if (resNode && !unitScope.vars.has(unitName.toUpperCase())) {
        const fnSelf = createVarInfo(unitName, nameNode ?? null);
        fnSelf.type = returnType;
        fnSelf.isFunctionResult = true;
        fnSelf.isInitialized = true;
        unitScope.vars.set(fnSelf.upper, fnSelf);
      }
    }

    // Split direct statements vs CONTAINS internal/module procedures
    const bodyNodes: SyntaxNode[] = [];
    const containedUnits: SyntaxNode[] = [];
    let sawContains = false;
    for (const c of unitNode.children) {
      if (c.type === "CONTAINS_KEYWORD") {
        sawContains = true;
        continue;
      }
      if (
        sawContains &&
        (c.type === "SubroutineDeclaration" ||
          c.type === "FunctionDeclaration" ||
          c.type === "SeparateModuleSubprogram")
      ) {
        containedUnits.push(c);
      } else if (c.type === "Statement") {
        bodyNodes.push(c);
      }
    }

    // Register internal / module CONTAINS procedures in this scope before analyzing body
    for (const sub of containedUnits) {
      const sig = collectProcedureSignature(sub, false);
      if (sig) unitScope.usedProcs.set(sig.upper, sig);
    }

    analyzeStatementList(bodyNodes, unitScope, effectiveKind === "SUBROUTINE" || effectiveKind === "FUNCTION");

    if (isBindC) {
      checkBindCProcedure(unitNode);
    }

    // Mark parent vars as host-associated for contained subprograms
    for (const sub of containedUnits) {
      analyzeProgramUnit(sub, unitScope);
    }

    finishUnitScope(unitScope);
  };

  // Pass 2: Walk SourceFile, handling both valid ProgramUnits and top-level / unclosed-unit recovery
  const rootScope = makeScope("SCRIPT", "SCRIPT", false, null);
  let activeTopScope: UnitScope = rootScope;
  const pendingTopStmts: SyntaxNode[] = [];

  const flushTopStmts = (): void => {
    if (pendingTopStmts.length > 0) {
      analyzeStatementList(
        pendingTopStmts,
        activeTopScope,
        activeTopScope.kind === "SUBROUTINE" || activeTopScope.kind === "FUNCTION",
      );
      pendingTopStmts.length = 0;
    }
    if (activeTopScope !== rootScope) {
      finishUnitScope(activeTopScope);
      activeTopScope = rootScope;
    }
  };

  const rootChildren = root.children;
  for (let i = 0; i < rootChildren.length; i++) {
    const ch = rootChildren[i]!;
    if (ch.type === "ProgramUnit") {
      flushTopStmts();
      const inner = ch.namedChildren[0];
      if (inner) analyzeProgramUnit(inner, null);
      continue;
    }
    if (
      ch.type === "ProgramDeclaration" ||
      ch.type === "ModuleDeclaration" ||
      ch.type === "SubmoduleDeclaration" ||
      ch.type === "SubroutineDeclaration" ||
      ch.type === "FunctionDeclaration"
    ) {
      flushTopStmts();
      analyzeProgramUnit(ch, null);
      continue;
    }

    // Handle unclosed program unit header recovered directly under SourceFile
    if (
      ch.type === "SUBROUTINE_KEYWORD" ||
      ch.type === "FUNCTION_KEYWORD" ||
      ch.type === "MODULE_KEYWORD" ||
      ch.type === "PROGRAM_KEYWORD"
    ) {
      flushTopStmts();
      const kwKind =
        ch.type === "SUBROUTINE_KEYWORD"
          ? "SUBROUTINE"
          : ch.type === "FUNCTION_KEYWORD"
            ? "FUNCTION"
            : ch.type === "MODULE_KEYWORD"
              ? "MODULE"
              : "PROGRAM";
      let unitName = "UNKNOWN";
      let endIdx = ch.endIndex;
      let paramList: SyntaxNode | null = null;
      if (i + 1 < rootChildren.length && rootChildren[i + 1]!.type === "IDENTIFIER") {
        const idN = rootChildren[i + 1]!;
        unitName = idN.text.trim();
        endIdx = idN.endIndex;
        i++;
      }
      // Look ahead for ParameterList
      for (let j = i + 1; j < rootChildren.length && j <= i + 4; j++) {
        const peek = rootChildren[j]!;
        if (peek.type === "ParameterList") {
          paramList = peek;
          endIdx = peek.endIndex;
        } else if (peek.type === ")") {
          endIdx = peek.endIndex;
          i = j;
          break;
        } else if (peek.type === "Statement" || peek.type === "ERROR") {
          break;
        }
      }
      emit(
        FortranErrorCode.UNCLOSED_BLOCK,
        FortranErrorCode.UNCLOSED_BLOCK.message(`${kwKind} ${unitName}`),
        norm.mapSpan(ch.startIndex, endIdx),
      );
      activeTopScope = makeScope(kwKind, unitName, false, null);
      if (paramList) {
        for (const p of paramList.children) {
          if (p.type !== "IDENTIFIER") continue;
          const v = createVarInfo(p.text.trim(), p);
          v.isDummy = true;
          v.isInitialized = true;
          activeTopScope.vars.set(v.upper, v);
        }
      }
      continue;
    }

    if (ch.type === "Statement") {
      pendingTopStmts.push(ch);
    }
  }
  if (pendingTopStmts.length > 0) {
    analyzeStatementList(
      pendingTopStmts,
      activeTopScope,
      activeTopScope.kind === "SUBROUTINE" || activeTopScope.kind === "FUNCTION",
    );
  }
  finishUnitScope(activeTopScope);

  // M4104: COMMON block type/byte-size layout verification across program units
  const resolveVarByteSize = (
    entryScope: UnitScope,
    item: { name: string; upper: string; declDims: FortranDimensionInfo | null },
  ): { base: BaseType; bytes: number | null } => {
    const v = entryScope.vars.get(item.upper);
    let base: BaseType = v?.type.base ?? "UNKNOWN";
    let scalarBytes: number | undefined = v?.byteSize ?? v?.type.byteSize;
    if (base === "UNKNOWN" && !entryScope.hasImplicitNone) {
      const ch0 = item.upper.charCodeAt(0);
      if (ch0 >= 73 && ch0 <= 78) {
        // I..N implicit integer
        base = "INTEGER";
        scalarBytes = 4;
      } else {
        base = "REAL";
        scalarBytes = 4;
      }
    }
    if (scalarBytes === undefined && base !== "UNKNOWN" && base !== "DERIVED") {
      scalarBytes = defaultByteSizeForBase(base, false);
    }
    if (scalarBytes === undefined) return { base, bytes: null };
    const dims = v?.dims ?? item.declDims;
    if (dims) {
      let elemCount = 1;
      for (const ext of dims.shape) {
        if (ext === null) return { base, bytes: null };
        elemCount *= ext;
      }
      return { base, bytes: scalarBytes * elemCount };
    }
    return { base, bytes: scalarBytes };
  };

  for (const [blockName, entries] of commonBlocks.entries()) {
    if (entries.length < 2) continue;
    const first = entries[0]!;
    const firstResolved = first.vars.map((v) => resolveVarByteSize(first.scope, v));
    const firstTotal = firstResolved.every((r) => r.bytes !== null)
      ? firstResolved.reduce((acc, r) => acc + (r.bytes ?? 0), 0)
      : null;

    for (let i = 1; i < entries.length; i++) {
      const cur = entries[i]!;
      const curResolved = cur.vars.map((v) => resolveVarByteSize(cur.scope, v));
      const curTotal = curResolved.every((r) => r.bytes !== null)
        ? curResolved.reduce((acc, r) => acc + (r.bytes ?? 0), 0)
        : null;

      if (firstTotal !== null && curTotal !== null && firstTotal !== curTotal) {
        emitNode(
          FortranErrorCode.COMMON_TYPE_SIZE_MISMATCH,
          FortranErrorCode.COMMON_TYPE_SIZE_MISMATCH.message(
            blockName,
            `size ${curTotal} bytes differs from ${firstTotal} bytes in earlier declaration`,
          ),
          cur.node,
          [nodeRelated(first.node, `Earlier COMMON '/${blockName}/' declaration (${firstTotal} bytes).`)],
        );
      } else if ((firstTotal === null || curTotal === null) && first.vars.length !== cur.vars.length) {
        emitNode(
          FortranErrorCode.COMMON_TYPE_SIZE_MISMATCH,
          FortranErrorCode.COMMON_TYPE_SIZE_MISMATCH.message(
            blockName,
            `element count ${cur.vars.length} differs from ${first.vars.length} in earlier declaration`,
          ),
          cur.node,
          [nodeRelated(first.node, `Earlier COMMON '/${blockName}/' declaration (${first.vars.length} element(s)).`)],
        );
      }
    }
  }

  // Pass 3: Surface WASM GLR ERROR and MISSING CST nodes as M4082 / M4083
  const visitSyntaxErrors = (node: SyntaxNode): void => {
    if (node.isMissing) {
      if (node.type.startsWith("END_")) {
        emitNode(FortranErrorCode.UNCLOSED_BLOCK, FortranErrorCode.UNCLOSED_BLOCK.message(node.type), node);
      } else {
        emitNode(
          FortranErrorCode.INVALID_STATEMENT_SYNTAX,
          FortranErrorCode.INVALID_STATEMENT_SYNTAX.message(`missing expected '${node.type}'`),
          node,
        );
      }
      return;
    }
    if (node.type === "ERROR") {
      const blockOpener = isErrorBlockOpener(node);
      if (blockOpener) {
        emitNode(FortranErrorCode.UNCLOSED_BLOCK, FortranErrorCode.UNCLOSED_BLOCK.message(blockOpener), node);
      } else {
        const snippet = collapseSpacesNoRegex(node.text).slice(0, 60);
        emitNode(
          FortranErrorCode.INVALID_STATEMENT_SYNTAX,
          FortranErrorCode.INVALID_STATEMENT_SYNTAX.message(
            snippet ? `unrecognized Fortran statement '${snippet}'` : "malformed Fortran statement",
          ),
          node,
        );
      }
      return;
    }
    if (
      node.type === "Statement" &&
      node.children.length >= 2 &&
      node.children[0]?.type === "NUMBER" &&
      node.children[1]!.startPosition.row > node.children[0].startPosition.row
    ) {
      emitNode(
        FortranErrorCode.INVALID_STATEMENT_SYNTAX,
        FortranErrorCode.INVALID_STATEMENT_SYNTAX.message(`unrecognized Fortran statement '${node.children[0].text}'`),
        node.children[0],
      );
    }
    for (const c of node.children) {
      visitSyntaxErrors(c);
    }
  };
  visitSyntaxErrors(root);

  if (formalFacts?.unreachableLines && formalFacts.unreachableLines.size > 0) {
    const coveredDeadLines = new Set<number>();
    for (const d of diagnostics) {
      if (d.id === "M4074") {
        const endLn = d.endLine ?? d.line;
        for (let ln = d.line; ln <= endLn; ln++) coveredDeadLines.add(ln);
      }
    }
    const lineStarts: number[] = [0];
    for (let idx = 0; idx < source.length; idx++) {
      if (source.charCodeAt(idx) === 10) lineStarts.push(idx + 1);
    }
    const srcLines = source.split(/\r?\n/);
    for (const ln of [...formalFacts.unreachableLines].sort((a, b) => a - b)) {
      if (ln < 1 || ln > srcLines.length || coveredDeadLines.has(ln)) continue;
      const lineText = srcLines[ln - 1] ?? "";
      const trimmed = lineText.trim();
      if (!trimmed || trimmed.startsWith("!")) continue;
      const baseOff = lineStarts[ln - 1] ?? 0;
      const leadWs = lineText.length - lineText.trimStart().length;
      const trimmedEnd = lineText.trimEnd().length;
      emit(
        FortranErrorCode.DEAD_CODE_AFTER_RETURN,
        `Unreachable branch or zero-trip DO loop statement detected on line ${ln}.`,
        {
          startOffset: baseOff + leadWs,
          endOffset: baseOff + Math.max(leadWs + 1, trimmedEnd),
          line: ln,
          column: leadWs + 1,
          endLine: ln,
          endColumn: Math.max(leadWs + 2, trimmedEnd + 1),
        },
      );
      coveredDeadLines.add(ln);
    }
  }

  return diagnostics;
}

export const lintFortran = lintFortranSource;

export * from "./workspace.js";
