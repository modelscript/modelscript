// SPDX-License-Identifier: AGPL-3.0-or-later
// C-ABI Struct Layout, Field Offset, Alignment, Total Size, Padding, Pointer Nullability,
// and Calling-Convention Witness Verifier.
// Stage-0 compatible: flat SoA arena classes, zero generics, strict unsafe blocks.
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { auditStrEq } from "./contracts-core";

// ─── ABI Primitive Kinds ─────────────────────────────────────────────────────

export const ABI_VOID: i32 = 0;
export const ABI_BOOL: i32 = 1;
export const ABI_I8: i32 = 2;
export const ABI_U8: i32 = 3;
export const ABI_I16: i32 = 4;
export const ABI_U16: i32 = 5;
export const ABI_I32: i32 = 6;
export const ABI_U32: i32 = 7;
export const ABI_I64: i32 = 8;
export const ABI_U64: i32 = 9;
export const ABI_F32: i32 = 10;
export const ABI_F64: i32 = 11;
export const ABI_PTR: i32 = 12;
export const ABI_CHAR: i32 = 13;
export const ABI_STRUCT: i32 = 14;
export const ABI_SIZE_T: i32 = 15;

// ─── Calling Conventions ─────────────────────────────────────────────────────

export const ABI_CC_CDECL: i32 = 0;
export const ABI_CC_SYSV64: i32 = 1;
export const ABI_CC_WIN64: i32 = 2;
export const ABI_CC_AAPCS64: i32 = 3;
export const ABI_CC_WASM32: i32 = 4;

// ─── Pointer Nullability Modes ───────────────────────────────────────────────

export const ABI_NULL_NONNULL: i32 = 0;
export const ABI_NULL_NULLABLE: i32 = 1;
export const ABI_NULL_BORROWED: i32 = 2;

// ─── Diagnostic Codes ────────────────────────────────────────────────────────

export const ABI_OK: i32 = 0;
export const ABI_ERR_FIELD_COUNT: i32 = 1;
export const ABI_ERR_FIELD_TYPE: i32 = 2;
export const ABI_ERR_FIELD_OFFSET: i32 = 3;
export const ABI_ERR_FIELD_SIZE: i32 = 4;
export const ABI_ERR_FIELD_ALIGN: i32 = 5;
export const ABI_ERR_STRUCT_SIZE: i32 = 6;
export const ABI_ERR_STRUCT_ALIGN: i32 = 7;
export const ABI_ERR_PADDING_MISMATCH: i32 = 8;
export const ABI_ERR_NULLABILITY: i32 = 9;
export const ABI_ERR_CALLCONV: i32 = 10;
export const ABI_ERR_ARITY: i32 = 11;
export const ABI_ERR_RET_TYPE: i32 = 12;
export const ABI_ERR_INDIRECTION: i32 = 13;
export const ABI_ERR_PARAM_TYPE: i32 = 14;
export const ABI_WARN_CHAR_NUL: i32 = 15;
export const ABI_WARN_ARRAY_LAYOUT: i32 = 16;
export const ABI_WARN_TAIL_PAD: i32 = 17;

export function abiKindSize(kind: i32, ptrSize: i32): i32 {
  if (kind == ABI_VOID) return 0;
  if (kind == ABI_BOOL || kind == ABI_I8 || kind == ABI_U8 || kind == ABI_CHAR) return 1;
  if (kind == ABI_I16 || kind == ABI_U16) return 2;
  if (kind == ABI_I32 || kind == ABI_U32 || kind == ABI_F32) return 4;
  if (kind == ABI_I64 || kind == ABI_U64 || kind == ABI_F64) return 8;
  if (kind == ABI_PTR || kind == ABI_SIZE_T) return ptrSize;
  return 0;
}

export function abiAlignUp(val: i32, align: i32): i32 {
  if (align <= 1) return val;
  let rem = val % align;
  if (rem == 0) return val;
  return val + (align - rem);
}

// ─── Struct Layout Witness Spec ──────────────────────────────────────────────

export class AbiStructSpec {
  name: String;
  ptrSize: i32;
  isPacked: bool;
  explicitAlign: i32; // 0 => natural max field align
  totalSize: i32;
  structAlign: i32;
  internalPadBytes: i32;
  tailPadBytes: i32;

  fieldCount: i32;
  fieldCap: i32;
  fieldNamePtrs: usize*;
  fieldNameLens: i32*;
  fieldKinds: i32*;
  fieldSizes: i32*;
  fieldAligns: i32*;
  fieldOffsets: i32*;
  fieldArrayLens: i32*;
  fieldNulls: i32*;
  fieldPadBefore: i32*;

  constructor(name: String, ptrSize: i32, isPacked: bool) {
    let cap = 16;
    this.name = name;
    this.ptrSize = ptrSize if (ptrSize == 4 || ptrSize == 8) else 8;
    this.isPacked = isPacked;
    this.explicitAlign = 0;
    this.totalSize = 0;
    this.structAlign = 1;
    this.internalPadBytes = 0;
    this.tailPadBytes = 0;
    this.fieldCount = 0;
    this.fieldCap = cap;
    unsafe {
      this.fieldNamePtrs = alloc((cap as usize) * 8) as usize*;
      this.fieldNameLens = alloc((cap as usize) * 4) as i32*;
      this.fieldKinds = alloc((cap as usize) * 4) as i32*;
      this.fieldSizes = alloc((cap as usize) * 4) as i32*;
      this.fieldAligns = alloc((cap as usize) * 4) as i32*;
      this.fieldOffsets = alloc((cap as usize) * 4) as i32*;
      this.fieldArrayLens = alloc((cap as usize) * 4) as i32*;
      this.fieldNulls = alloc((cap as usize) * 4) as i32*;
      this.fieldPadBefore = alloc((cap as usize) * 4) as i32*;
    }
  }

  ensureCap(): void {
    if (this.fieldCount < this.fieldCap) return;
    let nc = this.fieldCap * 2;
    unsafe {
      let nNP = alloc((nc as usize) * 8) as usize*;
      let nNL = alloc((nc as usize) * 4) as i32*;
      let nK = alloc((nc as usize) * 4) as i32*;
      let nS = alloc((nc as usize) * 4) as i32*;
      let nA = alloc((nc as usize) * 4) as i32*;
      let nO = alloc((nc as usize) * 4) as i32*;
      let nAr = alloc((nc as usize) * 4) as i32*;
      let nNu = alloc((nc as usize) * 4) as i32*;
      let nPb = alloc((nc as usize) * 4) as i32*;
      for (let i: i32 = 0; i < this.fieldCount; i += 1) {
        nNP[i] = this.fieldNamePtrs[i];
        nNL[i] = this.fieldNameLens[i];
        nK[i] = this.fieldKinds[i];
        nS[i] = this.fieldSizes[i];
        nA[i] = this.fieldAligns[i];
        nO[i] = this.fieldOffsets[i];
        nAr[i] = this.fieldArrayLens[i];
        nNu[i] = this.fieldNulls[i];
        nPb[i] = this.fieldPadBefore[i];
      }
      this.fieldNamePtrs = nNP;
      this.fieldNameLens = nNL;
      this.fieldKinds = nK;
      this.fieldSizes = nS;
      this.fieldAligns = nA;
      this.fieldOffsets = nO;
      this.fieldArrayLens = nAr;
      this.fieldNulls = nNu;
      this.fieldPadBefore = nPb;
    }
    this.fieldCap = nc;
  }

  addField(name: String, kind: i32, nullable: i32): i32 {
    let elemSz = abiKindSize(kind, this.ptrSize);
    let elemAlign = 1 if this.isPacked else (elemSz if elemSz > 0 else 1);
    return this.addFieldExplicit(name, kind, elemSz, elemAlign, -1, 1, nullable);
  }

  addArrayField(name: String, kind: i32, arrayLen: i32, nullable: i32): i32 {
    let elemSz = abiKindSize(kind, this.ptrSize);
    let elemAlign = 1 if this.isPacked else (elemSz if elemSz > 0 else 1);
    let cnt = arrayLen if arrayLen > 0 else 1;
    return this.addFieldExplicit(name, kind, elemSz * cnt, elemAlign, -1, cnt, nullable);
  }

  addFieldExplicit(
    name: String,
    kind: i32,
    size: i32,
    align: i32,
    offset: i32,
    arrayLen: i32,
    nullable: i32
  ): i32 {
    this.ensureCap();
    let idx = this.fieldCount;
    unsafe {
      this.fieldNamePtrs[idx] = name.data as usize;
      this.fieldNameLens[idx] = name.len as i32;
      this.fieldKinds[idx] = kind;
      this.fieldSizes[idx] = size;
      this.fieldAligns[idx] = align if align > 0 else 1;
      this.fieldOffsets[idx] = offset;
      this.fieldArrayLens[idx] = arrayLen;
      this.fieldNulls[idx] = nullable;
      this.fieldPadBefore[idx] = 0;
    }
    this.fieldCount = idx + 1;
    return idx;
  }

  getFieldName(idx: i32): String {
    unsafe {
      return String.new(this.fieldNamePtrs[idx], this.fieldNameLens[idx] as isize);
    }
  }

  // Compute C23 natural aligned offsets, internal padding, tail padding, struct alignment & total size.
  computeNaturalLayout(): void {
    let cur: i32 = 0;
    let maxAlign: i32 = 1;
    let intPad: i32 = 0;
    unsafe {
      for (let i: i32 = 0; i < this.fieldCount; i += 1) {
        let a = 1 if this.isPacked else this.fieldAligns[i];
        if (a > maxAlign) maxAlign = a;
        let aligned = abiAlignUp(cur, a);
        let pad = aligned - cur;
        this.fieldPadBefore[i] = pad;
        intPad += pad;
        this.fieldOffsets[i] = aligned;
        cur = aligned + this.fieldSizes[i];
      }
    }
    if (this.explicitAlign > maxAlign) maxAlign = this.explicitAlign;
    let total = cur if this.isPacked else abiAlignUp(cur, maxAlign);
    this.structAlign = 1 if this.isPacked else maxAlign;
    this.internalPadBytes = intPad;
    this.tailPadBytes = total - cur;
    this.totalSize = total;
  }

  // Recompute padding metrics from explicitly provided offsets/totalSize/structAlign.
  finalizeExplicitLayout(totalSizeVal: i32, structAlignVal: i32): void {
    let cur: i32 = 0;
    let intPad: i32 = 0;
    unsafe {
      for (let i: i32 = 0; i < this.fieldCount; i += 1) {
        let off = this.fieldOffsets[i];
        let pad = off - cur;
        if (pad < 0) pad = 0;
        this.fieldPadBefore[i] = pad;
        intPad += pad;
        cur = off + this.fieldSizes[i];
      }
    }
    this.internalPadBytes = intPad;
    this.totalSize = totalSizeVal;
    this.structAlign = structAlignVal if structAlignVal > 0 else 1;
    this.tailPadBytes = totalSizeVal - cur if totalSizeVal >= cur else 0;
  }
}

// ─── Function Calling-Convention Witness Spec ────────────────────────────────

export class AbiFnSpec {
  name: String;
  callingConv: i32;
  retKind: i32;
  retNullable: i32;
  paramCount: i32;
  paramCap: i32;
  paramKinds: i32*;
  paramIsPtr: u8*;
  paramIsByVal: u8*;
  paramRanks: i32*;
  paramNulls: i32*;
  paramHasCharLen: u8*;

  constructor(name: String, callingConv: i32, retKind: i32, retNullable: i32) {
    let cap = 16;
    this.name = name;
    this.callingConv = callingConv;
    this.retKind = retKind;
    this.retNullable = retNullable;
    this.paramCount = 0;
    this.paramCap = cap;
    unsafe {
      this.paramKinds = alloc((cap as usize) * 4) as i32*;
      this.paramIsPtr = alloc(cap as usize) as u8*;
      this.paramIsByVal = alloc(cap as usize) as u8*;
      this.paramRanks = alloc((cap as usize) * 4) as i32*;
      this.paramNulls = alloc((cap as usize) * 4) as i32*;
      this.paramHasCharLen = alloc(cap as usize) as u8*;
    }
  }

  addParam(
    kind: i32,
    isPtr: bool,
    isByVal: bool,
    rank: i32,
    nullable: i32,
    hasCharLen: bool
  ): i32 {
    if (this.paramCount >= this.paramCap) {
      let nc = this.paramCap * 2;
      unsafe {
        let nK = alloc((nc as usize) * 4) as i32*;
        let nP = alloc(nc as usize) as u8*;
        let nV = alloc(nc as usize) as u8*;
        let nR = alloc((nc as usize) * 4) as i32*;
        let nN = alloc((nc as usize) * 4) as i32*;
        let nC = alloc(nc as usize) as u8*;
        for (let i: i32 = 0; i < this.paramCount; i += 1) {
          nK[i] = this.paramKinds[i];
          nP[i] = this.paramIsPtr[i];
          nV[i] = this.paramIsByVal[i];
          nR[i] = this.paramRanks[i];
          nN[i] = this.paramNulls[i];
          nC[i] = this.paramHasCharLen[i];
        }
        this.paramKinds = nK;
        this.paramIsPtr = nP;
        this.paramIsByVal = nV;
        this.paramRanks = nR;
        this.paramNulls = nN;
        this.paramHasCharLen = nC;
      }
      this.paramCap = nc;
    }
    let idx = this.paramCount;
    unsafe {
      this.paramKinds[idx] = kind;
      this.paramIsPtr[idx] = 1u8 if isPtr else 0u8;
      this.paramIsByVal[idx] = 1u8 if isByVal else 0u8;
      this.paramRanks[idx] = rank;
      this.paramNulls[idx] = nullable;
      this.paramHasCharLen[idx] = 1u8 if hasCharLen else 0u8;
    }
    this.paramCount = idx + 1;
    return idx;
  }
}

// ─── ABI Witness Report ──────────────────────────────────────────────────────

export class AbiWitnessReport {
  verified: bool;
  errCount: i32;
  warnCount: i32;
  diagCount: i32;
  diagCap: i32;
  diagCodes: i32*;
  diagIsErr: u8*;
  diagIndex: i32*;

  constructor() {
    let cap = 32;
    this.verified = true;
    this.errCount = 0;
    this.warnCount = 0;
    this.diagCount = 0;
    this.diagCap = cap;
    unsafe {
      this.diagCodes = alloc((cap as usize) * 4) as i32*;
      this.diagIsErr = alloc(cap as usize) as u8*;
      this.diagIndex = alloc((cap as usize) * 4) as i32*;
    }
  }

  pushDiag(code: i32, isErr: bool, idxVal: i32): void {
    if (this.diagCount >= this.diagCap) {
      let nc = this.diagCap * 2;
      unsafe {
        let nC = alloc((nc as usize) * 4) as i32*;
        let nE = alloc(nc as usize) as u8*;
        let nI = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.diagCount; i += 1) {
          nC[i] = this.diagCodes[i];
          nE[i] = this.diagIsErr[i];
          nI[i] = this.diagIndex[i];
        }
        this.diagCodes = nC;
        this.diagIsErr = nE;
        this.diagIndex = nI;
      }
      this.diagCap = nc;
    }
    let idx = this.diagCount;
    unsafe {
      this.diagCodes[idx] = code;
      this.diagIsErr[idx] = 1u8 if isErr else 0u8;
      this.diagIndex[idx] = idxVal;
    }
    this.diagCount = idx + 1;
    if (isErr) {
      this.errCount += 1;
      this.verified = false;
    } else {
      this.warnCount += 1;
    }
  }

  hasCode(code: i32): bool {
    unsafe {
      for (let i: i32 = 0; i < this.diagCount; i += 1) {
        if (this.diagCodes[i] == code) return true;
      }
    }
    return false;
  }
}

// ─── Struct Layout Witness Verifier ──────────────────────────────────────────

export function verifyAbiStructWitness(
  expected: AbiStructSpec,
  actual: AbiStructSpec
): AbiWitnessReport {
  let rep = new AbiWitnessReport();

  if (expected.fieldCount != actual.fieldCount) {
    rep.pushDiag(ABI_ERR_FIELD_COUNT, true, actual.fieldCount);
  }

  let lim = expected.fieldCount if expected.fieldCount < actual.fieldCount else actual.fieldCount;
  unsafe {
    for (let i: i32 = 0; i < lim; i += 1) {
      let eKind = expected.fieldKinds[i];
      let aKind = actual.fieldKinds[i];
      if (eKind != aKind) {
        rep.pushDiag(ABI_ERR_FIELD_TYPE, true, i);
      }
      if (expected.fieldSizes[i] != actual.fieldSizes[i]) {
        rep.pushDiag(ABI_ERR_FIELD_SIZE, true, i);
      }
      if (expected.fieldAligns[i] != actual.fieldAligns[i]) {
        rep.pushDiag(ABI_ERR_FIELD_ALIGN, true, i);
      }
      if (expected.fieldOffsets[i] != actual.fieldOffsets[i]) {
        rep.pushDiag(ABI_ERR_FIELD_OFFSET, true, i);
      }
      if (expected.fieldPadBefore[i] != actual.fieldPadBefore[i]) {
        rep.pushDiag(ABI_ERR_PADDING_MISMATCH, true, i);
      }
      // Pointer nullability: expected non-null must not receive nullable actual
      if (eKind == ABI_PTR || aKind == ABI_PTR) {
        if (expected.fieldNulls[i] == ABI_NULL_NONNULL && actual.fieldNulls[i] == ABI_NULL_NULLABLE) {
          rep.pushDiag(ABI_ERR_NULLABILITY, true, i);
        }
      }
      // Suppress unused helper warning
      let _eq = auditStrEq(expected.getFieldName(i), actual.getFieldName(i));
      if (!_eq) {
        // Field name mismatch alone is tolerated only if offset/type/size/align match
      }
    }
  }

  if (expected.structAlign != actual.structAlign) {
    rep.pushDiag(ABI_ERR_STRUCT_ALIGN, true, actual.structAlign);
  }
  if (expected.totalSize != actual.totalSize) {
    rep.pushDiag(ABI_ERR_STRUCT_SIZE, true, actual.totalSize);
  }
  if (expected.tailPadBytes != actual.tailPadBytes) {
    rep.pushDiag(ABI_ERR_PADDING_MISMATCH, true, -1);
  } else if (actual.tailPadBytes > 0) {
    rep.pushDiag(ABI_WARN_TAIL_PAD, false, actual.tailPadBytes);
  }

  return rep;
}

// ─── Calling-Convention & FFI Prototype Witness Verifier ─────────────────────

export function verifyAbiCallWitness(
  caller: AbiFnSpec,
  callee: AbiFnSpec
): AbiWitnessReport {
  let rep = new AbiWitnessReport();

  if (caller.callingConv != callee.callingConv) {
    rep.pushDiag(ABI_ERR_CALLCONV, true, callee.callingConv);
  }
  if (caller.paramCount != callee.paramCount) {
    rep.pushDiag(ABI_ERR_ARITY, true, callee.paramCount);
    return rep;
  }
  if (caller.retKind != callee.retKind) {
    rep.pushDiag(ABI_ERR_RET_TYPE, true, -1);
  }
  if (caller.retKind == ABI_PTR && caller.retNullable == ABI_NULL_NONNULL && callee.retNullable == ABI_NULL_NULLABLE) {
    rep.pushDiag(ABI_ERR_NULLABILITY, true, -1);
  }

  unsafe {
    for (let i: i32 = 0; i < caller.paramCount; i += 1) {
      let cKind = caller.paramKinds[i];
      let dKind = callee.paramKinds[i];
      let cPtr = caller.paramIsPtr[i] != 0u8;
      let dPtr = callee.paramIsPtr[i] != 0u8;
      let cByVal = caller.paramIsByVal[i] != 0u8;
      let dByVal = callee.paramIsByVal[i] != 0u8;
      let cRank = caller.paramRanks[i];
      let dRank = callee.paramRanks[i];

      if (cKind != dKind) {
        rep.pushDiag(ABI_ERR_PARAM_TYPE, true, i);
      }
      if (cPtr != dPtr || cByVal != dByVal) {
        rep.pushDiag(ABI_ERR_INDIRECTION, true, i);
      }
      // Callee requiring non-null cannot safely accept nullable caller argument
      if ((cPtr || dPtr) && callee.paramNulls[i] == ABI_NULL_NONNULL && caller.paramNulls[i] == ABI_NULL_NULLABLE) {
        rep.pushDiag(ABI_ERR_NULLABILITY, true, i);
      }
      if (cKind == ABI_CHAR && (cPtr || dPtr) && caller.paramHasCharLen[i] == 0u8) {
        rep.pushDiag(ABI_WARN_CHAR_NUL, false, i);
      }
      if (cRank >= 2 || dRank >= 2) {
        rep.pushDiag(ABI_WARN_ARRAY_LAYOUT, false, i);
      }
    }
  }

  return rep;
}
