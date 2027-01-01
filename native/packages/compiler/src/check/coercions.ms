// SPDX-License-Identifier: AGPL-3.0-or-later
// Range-checked coercion helpers for untyped integer literals (`i8`/`u8`/`i16`/`u16`/`i32`/`u32`/`i64`/`u64`/`isize`/`usize`).
// Stage-0 safe: no generics, no 6-char *Mark locals, no ternary string literals.
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind } from "../ir/ast";
import {
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I128,
  TY_I8,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U128,
  TY_U8,
  TY_USIZE,
} from "../ir/types";
import { TK_MINUS, TK_PLUS } from "../parse/tokens";

const I8_MIN: i64 = -128 as i64;
const I8_MAX: i64 = 127 as i64;
const U8_MAX: i64 = 255 as i64;
const I16_MIN: i64 = -32768 as i64;
const I16_MAX: i64 = 32767 as i64;
const U16_MAX: i64 = 65535 as i64;
const I32_MIN: i64 = (0 as i64) - ((1 as i64) << (31 as i64));
const I32_MAX: i64 = ((1 as i64) << (31 as i64)) - (1 as i64);
const U32_MAX: i64 = ((1 as i64) << (32 as i64)) - (1 as i64);
const I64_MIN: i64 = (1 as i64) << (63 as i64);

// Extracts the signed 64-bit value of a raw `NodeKind.Int` node, respecting legacy `intVal`-only nodes.
function readRawIntVal64(lit: AstNode): i64 {
  if ((lit.intVal64 as i32) == lit.intVal) {
    return lit.intVal64;
  }
  if (lit.intVal64 != (0 as i64) && lit.intVal == 0) {
    return lit.intVal64;
  }
  return lit.intVal as i64;
}

// Returns true when `node` is an untyped integer literal (`42`, `-42`, `+42`).
// Explicitly suffixed literals like `42i64` are lowered to `NodeKind.Cast` and return false.
export function isUntypedIntLiteral(node: AstNode?): bool {
  if (node == null) return false;
  if (node.kind == NodeKind.Int) return true;
  if (node.kind == NodeKind.Unary && (node.op == TK_MINUS || node.op == TK_PLUS)) {
    let inner = node.left;
    return inner != null && inner.kind == NodeKind.Int;
  }
  return false;
}

// Evaluates an untyped integer literal into `outVal[0]` (two's-complement i64 bits) and
// `outNeg[0]` (1 if mathematically negative, 0 otherwise).
// Returns false if `node` is not an untyped integer literal.
export function evalUntypedIntLiteral(node: AstNode?, outVal: i64*, outNeg: i32*): bool {
  if (node == null) return false;
  if (node.kind == NodeKind.Int) {
    let v = readRawIntVal64(node);
    unsafe {
      outVal[0] = v;
      if (v < (0 as i64)) {
        outNeg[0] = 1;
      } else {
        outNeg[0] = 0;
      }
    }
    return true;
  }
  if (node.kind == NodeKind.Unary && (node.op == TK_MINUS || node.op == TK_PLUS)) {
    let inner = node.left;
    if (inner == null || inner.kind != NodeKind.Int) return false;
    let raw = readRawIntVal64(inner);
    if (node.op == TK_PLUS) {
      unsafe {
        outVal[0] = raw;
        if (raw < (0 as i64)) {
          outNeg[0] = 1;
        } else {
          outNeg[0] = 0;
        }
      }
      return true;
    }
    // Negating 0 produces non-negative 0.
    if (raw == (0 as i64)) {
      unsafe {
        outVal[0] = 0 as i64;
        outNeg[0] = 0;
      }
      return true;
    }
    // Negating a positive value yields a negative value; double-negating a negative yields positive.
    let negVal = (0 as i64) - raw;
    unsafe {
      outVal[0] = negVal;
      if (raw > (0 as i64)) {
        outNeg[0] = 1;
      } else if (raw == I64_MIN) {
        // `-(-2^63)` overflows signed i64; represent as non-negative magnitude (fits in u64, not i64).
        outNeg[0] = 0;
      } else {
        outNeg[0] = 0;
      }
    }
    return true;
  }
  return false;
}

// Returns true when `ty` is one of the primitive integer types covered by literal coercion.
export function isCoercibleIntTypeId(ty: i32): bool {
  return (
    ty == TY_I8 ||
    ty == TY_U8 ||
    ty == TY_I16 ||
    ty == TY_U16 ||
    ty == TY_I32 ||
    ty == TY_U32 ||
    ty == TY_I64 ||
    ty == TY_U64 ||
    ty == TY_I128 ||
    ty == TY_U128 ||
    ty == TY_USIZE
  );
}

// Returns true when `ty` is an unsigned primitive integer type.
export function isUnsignedIntTypeId(ty: i32): bool {
  return ty == TY_U8 || ty == TY_U16 || ty == TY_U32 || ty == TY_U64 || ty == TY_U128 || ty == TY_USIZE;
}

// Checks whether a decoded literal `(val, isNeg)` fits cleanly inside target `TY_*` integer type `targetTy`.
// When `is64Bit` is true, `TY_USIZE` uses 64-bit unsigned bounds; otherwise 32-bit unsigned bounds (wasm32).
export function intLiteralFitsTypeId(val: i64, isNeg: bool, targetTy: i32, is64Bit: bool): bool {
  if (targetTy == TY_I8) {
    return val >= I8_MIN && val <= I8_MAX;
  }
  if (targetTy == TY_U8) {
    if (isNeg) return false;
    return val >= (0 as i64) && val <= U8_MAX;
  }
  if (targetTy == TY_I16) {
    return val >= I16_MIN && val <= I16_MAX;
  }
  if (targetTy == TY_U16) {
    if (isNeg) return false;
    return val >= (0 as i64) && val <= U16_MAX;
  }
  if (targetTy == TY_I32) {
    return val >= I32_MIN && val <= I32_MAX;
  }
  if (targetTy == TY_U32) {
    if (isNeg) return false;
    return val >= (0 as i64) && val <= U32_MAX;
  }
  if (targetTy == TY_I64) {
    // Reject positive magnitude >= 2^63 (stored with sign bit set and `isNeg == false`).
    if (!isNeg && val < (0 as i64)) return false;
    return true;
  }
  if (targetTy == TY_U64) {
    return !isNeg;
  }
  if (targetTy == TY_I128) {
    return true;
  }
  if (targetTy == TY_U128) {
    return !isNeg;
  }
  if (targetTy == TY_USIZE) {
    if (isNeg) return false;
    if (is64Bit) return true;
    return val >= (0 as i64) && val <= U32_MAX;
  }
  return false;
}

// Helper returning the decoded two's-complement 64-bit value of a verified untyped integer literal.
function readUntypedIntVal(node: AstNode): i64 {
  if (node.kind == NodeKind.Int) {
    return readRawIntVal64(node);
  }
  let inner = node.left;
  if (inner == null || inner.kind != NodeKind.Int) return 0 as i64;
  let raw = readRawIntVal64(inner);
  if (node.op == TK_PLUS) return raw;
  if (raw == (0 as i64)) return 0 as i64;
  return (0 as i64) - raw;
}

// Helper returning true when a verified untyped integer literal is mathematically negative.
function readUntypedIntIsNeg(node: AstNode): bool {
  if (node.kind == NodeKind.Int) {
    return readRawIntVal64(node) < (0 as i64);
  }
  let inner = node.left;
  if (inner == null || inner.kind != NodeKind.Int) return false;
  let raw = readRawIntVal64(inner);
  if (node.op == TK_PLUS) return raw < (0 as i64);
  if (raw == (0 as i64)) return false;
  if (raw > (0 as i64)) return true;
  // Double-negating a negative value (including `-(-2^63)`) is non-negative.
  return false;
}

// Target-width-aware check whether untyped integer literal `node` can safely coerce to `targetTy`.
// Negative literals never silently coerce to unsigned types (`u8`, `u16`, `u32`, `u64`, `usize`).
export function canCoerceIntLiteralToWithWidth(node: AstNode?, targetTy: i32, is64Bit: bool): bool {
  if (node == null || !isCoercibleIntTypeId(targetTy)) return false;
  if (!isUntypedIntLiteral(node)) return false;
  let val = readUntypedIntVal(node);
  let isNeg = readUntypedIntIsNeg(node);
  return intLiteralFitsTypeId(val, isNeg, targetTy, is64Bit);
}

// Default wasm32 check whether untyped integer literal `node` can safely coerce to `targetTy`.
export function canCoerceIntLiteralTo(node: AstNode?, targetTy: i32): bool {
  return canCoerceIntLiteralToWithWidth(node, targetTy, false);
}

// Name-based check covering `"i8"`, `"u8"`, `"i16"`, `"u16"`, `"i32"`, `"u32"`, `"i64"`, `"u64"`, `"isize"`, `"usize"`.
// Distinguishes `isize` from `i32` accurately when `is64Bit` is true.
export function canCoerceIntLiteralToNamed(node: AstNode?, typeName: String, is64Bit: bool): bool {
  if (node == null || !typeName.isValid() || typeName.len <= 0) return false;
  if (!isUntypedIntLiteral(node)) return false;
  let val = readUntypedIntVal(node);
  let isNeg = readUntypedIntIsNeg(node);
  let p = typeName.data as usize;
  let l = typeName.len as i32;
  if (l == 2) {
    if (bytesSliceEqual(p, 2, "i8" as usize, 2)) return intLiteralFitsTypeId(val, isNeg, TY_I8, is64Bit);
    if (bytesSliceEqual(p, 2, "u8" as usize, 2)) return intLiteralFitsTypeId(val, isNeg, TY_U8, is64Bit);
    return false;
  }
  if (l == 3) {
    if (bytesSliceEqual(p, 3, "i16" as usize, 3)) return intLiteralFitsTypeId(val, isNeg, TY_I16, is64Bit);
    if (bytesSliceEqual(p, 3, "u16" as usize, 3)) return intLiteralFitsTypeId(val, isNeg, TY_U16, is64Bit);
    if (bytesSliceEqual(p, 3, "i32" as usize, 3)) return intLiteralFitsTypeId(val, isNeg, TY_I32, is64Bit);
    if (bytesSliceEqual(p, 3, "u32" as usize, 3)) return intLiteralFitsTypeId(val, isNeg, TY_U32, is64Bit);
    if (bytesSliceEqual(p, 3, "i64" as usize, 3)) return intLiteralFitsTypeId(val, isNeg, TY_I64, is64Bit);
    if (bytesSliceEqual(p, 3, "u64" as usize, 3)) return intLiteralFitsTypeId(val, isNeg, TY_U64, is64Bit);
    return false;
  }
  if (l == 5) {
    if (bytesSliceEqual(p, 5, "usize" as usize, 5)) return intLiteralFitsTypeId(val, isNeg, TY_USIZE, is64Bit);
    if (bytesSliceEqual(p, 5, "isize" as usize, 5)) {
      if (is64Bit) return intLiteralFitsTypeId(val, isNeg, TY_I64, true);
      return intLiteralFitsTypeId(val, isNeg, TY_I32, false);
    }
  }
  return false;
}

// Applies a range-checked integer literal coercion in place: folds `Unary(-/+, Int)` into `Int`
// and updates `node.resolvedType` to `targetTy`. Returns true when coerced, false when rejected.
export function coerceIntLiteralNode(node: AstNode?, targetTy: i32, is64Bit: bool): bool {
  if (node == null || !isCoercibleIntTypeId(targetTy)) return false;
  if (!isUntypedIntLiteral(node)) return false;
  let val = readUntypedIntVal(node);
  let isNeg = readUntypedIntIsNeg(node);
  if (!intLiteralFitsTypeId(val, isNeg, targetTy, is64Bit)) return false;
  if (node.kind == NodeKind.Unary) {
    node.kind = NodeKind.Int;
    node.op = 0;
    node.left = null;
  }
  node.intVal = val as i32;
  node.intVal64 = val;
  node.resolvedType = targetTy;
  return true;
}

// Returns true when `typeName` is a coercible integer primitive name (`i8`..`u64`, `isize`, `usize`).
export function isCoercibleIntTypeName(typeName: String): bool {
  if (!typeName.isValid() || typeName.len <= 0) return false;
  let p = typeName.data as usize;
  let l = typeName.len as i32;
  if (l == 2) {
    return bytesSliceEqual(p, 2, "i8" as usize, 2) || bytesSliceEqual(p, 2, "u8" as usize, 2);
  }
  if (l == 3) {
    return (
      bytesSliceEqual(p, 3, "i16" as usize, 3) ||
      bytesSliceEqual(p, 3, "u16" as usize, 3) ||
      bytesSliceEqual(p, 3, "i32" as usize, 3) ||
      bytesSliceEqual(p, 3, "u32" as usize, 3) ||
      bytesSliceEqual(p, 3, "i64" as usize, 3) ||
      bytesSliceEqual(p, 3, "u64" as usize, 3)
    );
  }
  if (l == 5) {
    return bytesSliceEqual(p, 5, "isize" as usize, 5) || bytesSliceEqual(p, 5, "usize" as usize, 5);
  }
  return false;
}
