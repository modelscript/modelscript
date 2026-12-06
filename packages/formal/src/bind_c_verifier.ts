// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/formal — Cross-Language C <-> Fortran `ISO_C_BINDING` Verifier.
 *
 * Verifies ABI and formal contract compatibility across Fortran `BIND(C, NAME="...")`
 * interfaces and C function prototypes:
 *   - Arity parity
 *   - `VALUE` attribute vs C pointer/by-value indirection
 *   - `ISO_C_BINDING` kind/width parity (`C_INT`/`int`, `C_DOUBLE`/`double`, `C_FLOAT`/`float`, etc.)
 *   - `CHARACTER` length / NUL-termination hazards
 *   - Multi-dimensional array row-major vs column-major layout hazards
 *   - Cross-boundary `FunctionSummaryRegistry` interval & nullability propagation
 */

import {
  FunctionSummaryRegistry,
  verifyFfiBoundaryContract,
  type FfiCallArgInfo,
} from "./abstract_interpretation/witness_refiner.js";

export interface BindCParamSpec {
  readonly name: string;
  /** Fortran type or ISO_C_BINDING kind (e.g. `INTEGER(C_INT)`, `REAL(C_DOUBLE)`, `TYPE(C_PTR)`, `CHARACTER(C_CHAR)`). */
  readonly fortranType: string;
  readonly isValue: boolean;
  readonly isPointer?: boolean | undefined;
  readonly rank?: number | undefined;
  readonly charLen?: number | "*" | undefined;
}

export interface BindCRoutineSpec {
  readonly fortranName: string;
  readonly bindCName: string;
  readonly isFunction: boolean;
  readonly returnType?: string | undefined;
  readonly params: readonly BindCParamSpec[];
  readonly line?: number | undefined;
  readonly uri?: string | undefined;
}

export interface CParamSpec {
  readonly name: string;
  readonly cType: string;
  readonly isPointer: boolean;
  readonly pointerDepth?: number | undefined;
  readonly isConst?: boolean | undefined;
  readonly rank?: number | undefined;
}

export interface CPrototypeSpec {
  readonly name: string;
  readonly returnType: string;
  readonly params: readonly CParamSpec[];
  readonly line?: number | undefined;
  readonly uri?: string | undefined;
}

export type BindCDiagnosticCode =
  | "BIND_C_ARITY_MISMATCH"
  | "BIND_C_VALUE_INDIRECTION_MISMATCH"
  | "BIND_C_TYPE_KIND_MISMATCH"
  | "BIND_C_RETURN_TYPE_MISMATCH"
  | "BIND_C_CHAR_NUL_HAZARD"
  | "BIND_C_ARRAY_LAYOUT_HAZARD"
  | "BIND_C_SUMMARY_INTERVAL_VIOLATION"
  | "BIND_C_SUMMARY_NULL_VIOLATION"
  | "BIND_C_SUMMARY_ARRAY_SIZE_VIOLATION"
  | "BIND_C_INDEX_BASE_HAZARD";

export interface BindCDiagnostic {
  readonly code: BindCDiagnosticCode;
  readonly severity: "error" | "warning";
  readonly bindCName: string;
  readonly fortranName: string;
  readonly message: string;
  readonly line?: number | undefined;
  readonly uri?: string | undefined;
}

type CanonicalPrimitive =
  | "int32"
  | "int64"
  | "int16"
  | "int8"
  | "size_t"
  | "float32"
  | "float64"
  | "bool"
  | "char"
  | "c_ptr"
  | "void"
  | "complex32"
  | "complex64"
  | "unknown";

function canonicalizeFortranBindType(raw: string): CanonicalPrimitive {
  const upper = raw.toUpperCase().replace(/\s+/g, "");
  if (upper === "VOID") return "void";
  if (upper.includes("C_PTR") || upper.includes("C_FUNPTR")) return "c_ptr";
  if (upper.includes("C_DOUBLE_COMPLEX") || upper.includes("COMPLEX(8)") || upper.includes("COMPLEX*16")) {
    return "complex64";
  }
  if (upper.includes("C_FLOAT_COMPLEX") || upper.includes("COMPLEX(4)") || upper.includes("COMPLEX*8")) {
    return "complex32";
  }
  if (
    upper.includes("C_DOUBLE") ||
    upper.includes("DOUBLEPRECISION") ||
    upper.includes("REAL(8)") ||
    upper.includes("REAL*8")
  ) {
    return "float64";
  }
  if (upper.includes("C_FLOAT") || upper.includes("REAL(4)") || upper.includes("REAL*4") || upper === "REAL") {
    return "float32";
  }
  if (
    upper.includes("C_INT64_T") ||
    upper.includes("C_LONG_LONG") ||
    upper.includes("INTEGER(8)") ||
    upper.includes("INTEGER*8")
  ) {
    return "int64";
  }
  if (upper.includes("C_SIZE_T")) return "size_t";
  if (upper.includes("C_INT16_T") || upper.includes("C_SHORT") || upper.includes("INTEGER(2)")) return "int16";
  if (upper.includes("C_INT8_T") || upper.includes("C_SIGNED_CHAR")) return "int8";
  if (upper.includes("C_INT") || upper.includes("INTEGER(4)") || upper.includes("INTEGER*4") || upper === "INTEGER") {
    return "int32";
  }
  if (upper.includes("C_BOOL") || upper.includes("LOGICAL")) return "bool";
  if (upper.includes("C_CHAR") || upper.startsWith("CHARACTER")) return "char";
  return "unknown";
}

function canonicalizeCType(raw: string): CanonicalPrimitive {
  const cleaned = raw
    .replace(/\b(const|volatile|restrict|static|inline|extern)\b/g, "")
    .replace(/[*[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

  if (cleaned === "void") {
    return raw.includes("*") ? "c_ptr" : "void";
  }
  if (cleaned.includes("double _complex") || cleaned.includes("double complex")) return "complex64";
  if (cleaned.includes("float _complex") || cleaned.includes("float complex")) return "complex32";
  if (cleaned === "double") return "float64";
  if (cleaned === "float") return "float32";
  if (cleaned === "int64_t" || cleaned === "uint64_t" || cleaned === "long long" || cleaned === "long long int") {
    return "int64";
  }
  if (cleaned === "size_t") return "size_t";
  if (cleaned === "int16_t" || cleaned === "uint16_t" || cleaned === "short" || cleaned === "short int") return "int16";
  if (cleaned === "int8_t" || cleaned === "uint8_t" || cleaned === "signed char" || cleaned === "unsigned char") {
    return "int8";
  }
  if (
    cleaned === "int" ||
    cleaned === "int32_t" ||
    cleaned === "uint32_t" ||
    cleaned === "unsigned int" ||
    cleaned === "signed int"
  ) {
    return "int32";
  }
  if (cleaned === "_bool" || cleaned === "bool") return "bool";
  if (cleaned === "char") return "char";
  if (raw.includes("void *") || raw.includes("void*")) return "c_ptr";
  return "unknown";
}

export function verifyBindCBoundary(
  fortranRoutines: readonly BindCRoutineSpec[],
  cPrototypes: readonly CPrototypeSpec[],
  options?: {
    fortranSummaries?: FunctionSummaryRegistry | undefined;
    cSummaries?: FunctionSummaryRegistry | undefined;
  },
): BindCDiagnostic[] {
  const diagnostics: BindCDiagnostic[] = [];
  const cByName = new Map<string, CPrototypeSpec>();
  for (const proto of cPrototypes) {
    cByName.set(proto.name, proto);
  }

  for (const f of fortranRoutines) {
    const cProto = cByName.get(f.bindCName);
    if (!cProto) continue;

    // 1. Arity check
    if (f.params.length !== cProto.params.length) {
      diagnostics.push({
        code: "BIND_C_ARITY_MISMATCH",
        severity: "error",
        bindCName: f.bindCName,
        fortranName: f.fortranName,
        message: `BIND(C) routine '${f.fortranName}' (C symbol '${f.bindCName}') declares ${f.params.length} parameter(s), but C prototype expects ${cProto.params.length}.`,
        line: f.line,
        uri: f.uri,
      });
      continue;
    }

    // 2. Return type check
    const expectedCRet = f.isFunction ? canonicalizeFortranBindType(f.returnType ?? "") : "void";
    const actualCRet = canonicalizeCType(cProto.returnType);
    if (expectedCRet !== "unknown" && actualCRet !== "unknown" && expectedCRet !== actualCRet) {
      diagnostics.push({
        code: "BIND_C_RETURN_TYPE_MISMATCH",
        severity: "error",
        bindCName: f.bindCName,
        fortranName: f.fortranName,
        message: `BIND(C) return type mismatch for '${f.bindCName}': Fortran returns '${f.returnType ?? "void"}' (${expectedCRet}), but C declares '${cProto.returnType}' (${actualCRet}).`,
        line: f.line,
        uri: f.uri,
      });
    }

    // 3. Per-parameter ABI checks
    for (let idx = 0; idx < f.params.length; idx++) {
      const fp = f.params[idx]!;
      const cp = cProto.params[idx]!;
      const fCanon = canonicalizeFortranBindType(fp.fortranType);
      const cCanon = canonicalizeCType(cp.cType);
      const fRank = fp.rank ?? 0;

      // Without VALUE (and excluding arrays/C_PTR passed by value), Fortran passes by reference -> C must accept pointer
      const isByRefFortran = !fp.isValue || fRank > 0;
      const isValCPtr = fp.isValue && fCanon === "c_ptr";
      if (!isValCPtr) {
        if (isByRefFortran && !cp.isPointer && (cp.rank ?? 0) === 0) {
          diagnostics.push({
            code: "BIND_C_VALUE_INDIRECTION_MISMATCH",
            severity: "error",
            bindCName: f.bindCName,
            fortranName: f.fortranName,
            message: `BIND(C) parameter '${fp.name}' in '${f.bindCName}' lacks 'VALUE' (passes by reference), but C parameter '${cp.name}' ('${cp.cType}') is passed by value.`,
            line: f.line,
            uri: f.uri,
          });
        } else if (!isByRefFortran && cp.isPointer && fCanon !== "c_ptr") {
          diagnostics.push({
            code: "BIND_C_VALUE_INDIRECTION_MISMATCH",
            severity: "error",
            bindCName: f.bindCName,
            fortranName: f.fortranName,
            message: `BIND(C) parameter '${fp.name}' in '${f.bindCName}' has 'VALUE', but C parameter '${cp.name}' ('${cp.cType}') expects a pointer.`,
            line: f.line,
            uri: f.uri,
          });
        }
      }

      // Kind/width parity (ignore void* <-> TYPE(C_PTR) or void* <-> Fortran reference)
      const cIsVoidPtr = cp.cType.replace(/\s+/g, "").toLowerCase() === "void*";
      if (fCanon !== "unknown" && cCanon !== "unknown" && fCanon !== cCanon) {
        if (!(fCanon === "c_ptr" && cp.isPointer) && !(cIsVoidPtr && !fp.isValue)) {
          diagnostics.push({
            code: "BIND_C_TYPE_KIND_MISMATCH",
            severity: "error",
            bindCName: f.bindCName,
            fortranName: f.fortranName,
            message: `BIND(C) type/width mismatch on parameter '${fp.name}' of '${f.bindCName}': Fortran '${fp.fortranType}' (${fCanon}) is incompatible with C '${cp.cType}' (${cCanon}).`,
            line: f.line,
            uri: f.uri,
          });
        }
      }

      // CHARACTER length / NUL-termination hazard
      if (fCanon === "char" && cCanon === "char" && cp.isPointer && fp.charLen === undefined) {
        diagnostics.push({
          code: "BIND_C_CHAR_NUL_HAZARD",
          severity: "warning",
          bindCName: f.bindCName,
          fortranName: f.fortranName,
          message: `BIND(C) character argument '${fp.name}' in '${f.bindCName}' maps to C 'char *'; ensure explicit C_NULL_CHAR termination and matching buffer length.`,
          line: f.line,
          uri: f.uri,
        });
      }

      // 2D+ Array layout hazard (Fortran column-major vs C row-major)
      if (fRank >= 2) {
        diagnostics.push({
          code: "BIND_C_ARRAY_LAYOUT_HAZARD",
          severity: "warning",
          bindCName: f.bindCName,
          fortranName: f.fortranName,
          message: `Rank-${fRank} array parameter '${fp.name}' across BIND(C) boundary '${f.bindCName}': Fortran uses column-major layout while C uses row-major layout.`,
          line: f.line,
          uri: f.uri,
        });
      }
    }

    // 4. Cross-boundary FunctionSummary interval & nullability propagation
    const fSummary = options?.fortranSummaries?.get(f.fortranName) ?? options?.fortranSummaries?.get(f.bindCName);
    const cSummary = options?.cSummaries?.get(f.bindCName) ?? options?.cSummaries?.get(f.fortranName);
    if (fSummary && cSummary) {
      const callerArgs: FfiCallArgInfo[] = f.params.map((fp, idx) => {
        const fParam =
          fSummary.params.find((p) => p.name.toLowerCase() === fp.name.toLowerCase()) ?? fSummary.params[idx];
        return {
          interval: fParam?.requiredInterval,
          canBeNull: fParam ? !fParam.requiresNonNull : undefined,
          arraySize: fParam?.requiredMinArraySize,
        };
      });
      const ffiViolations = verifyFfiBoundaryContract("fortran", cSummary, callerArgs);
      for (const v of ffiViolations) {
        let code: BindCDiagnosticCode = "BIND_C_SUMMARY_INTERVAL_VIOLATION";
        if (v.code === "FFI_NULL_VIOLATION") code = "BIND_C_SUMMARY_NULL_VIOLATION";
        else if (v.code === "FFI_ARRAY_SIZE_VIOLATION") code = "BIND_C_SUMMARY_ARRAY_SIZE_VIOLATION";
        else if (v.code === "FFI_INDEX_BASE_HAZARD") code = "BIND_C_INDEX_BASE_HAZARD";
        diagnostics.push({
          code,
          severity: v.severity,
          bindCName: f.bindCName,
          fortranName: f.fortranName,
          message: v.message,
          line: f.line,
          uri: f.uri,
        });
      }
    }
  }

  return diagnostics;
}
