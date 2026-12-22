// SPDX-License-Identifier: AGPL-3.0-or-later
// Hindley-Milner Type System Schema, Mathematical Transform Mixins, Tabular & Writeback Schemas.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
// Reuses `@modelscript/std` arena, core/math, text/ascii, and text/byte-buffer.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { cos, exp, max, min, sin, sqrt, tanh } from "@modelscript/std/core/math";
import { isAsciiDigit } from "@modelscript/std/text/ascii";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

export const TYPE_ID_INVALID: i32 = 0;

export enum TypeKind {
  Primitive = 0,
  Pointer = 1,
  Array = 2,
  Struct = 3,
  Function = 4,
  Error = 5,
  Variable = 6,
  Tensor = 7,
  SparseTensor = 8,
  Union = 9,
  Intersection = 10,
  Literal = 11,
  Conditional = 12,
  Mapped = 13,
  Record = 14,
  RecordField = 15,
}

export enum TypeCtorTag {
  None = 0,
  Function = 1,
  Array = 2,
  Pointer = 3,
  Custom = 4,
  Tensor = 5,
  SparseTensor = 6,
}

export enum WritebackMode {
  DirectSpan = 0,
  FieldReplace = 1,
  TemplateFormat = 2,
  CustomMutator = 3,
}

export enum TransformMixinKind {
  Interval = 0,
  Affine = 1,
  McCormick = 2,
  Tangent = 3,
  Adjoint = 4,
  Hessian = 5,
  Sparsity = 6,
  Csg = 7,
}

export enum TransformOpKind {
  Add = 0,
  Sub = 1,
  Mul = 2,
  Div = 3,
  Neg = 4,
  Sin = 5,
  Cos = 6,
  Exp = 7,
  Relu = 8,
  Sigmoid = 9,
  Tanh = 10,
  Sqrt = 11,
}

export enum TabularSheetKind {
  Flat = 0,
  Tree = 1,
  Matrix = 2,
  Pivot = 3,
}

export enum TabularColumnType {
  String = 0,
  Number = 1,
  Boolean = 2,
  Enum = 3,
  Xhtml = 4,
  Date = 5,
  Reference = 6,
  Contract = 7,
  Badge = 8,
  Quantity = 9,
  Expression = 10,
  Custom = 11,
}

export class SubtypeEdge {
  sourceId: i32;
  targetId: i32;
}

@inline
function sigmoidF64(x: f64): f64 {
  if (x >= 0.0) {
    let e = exp(-x);
    return 1.0 / (1.0 + e);
  }
  let e = exp(x);
  return e / (1.0 + e);
}

// SoA Hindley-Milner Type Arena with Union-Find, Occurs Check, Unification, and Subtyping
export class TypeSysSchema {
  kindsPtr: i32*;
  flagsPtr: i32*;
  sizesPtr: i32*;
  basesPtr: i32*;
  extrasPtr: i32*;
  ctorTagsPtr: i32*;
  ctorArg2Ptr: i32*;
  count: i32;
  cap: i32;
  subtypesPtr: usize;
  subtypeCount: i32;
  subtypeCap: i32;
  unifyErrorCount: i32;

  static create(initCap: i32): TypeSysSchema {
    let cap: i32 = initCap if initCap > 16 else 128;
    let sCap: i32 = 64;
    let ts: TypeSysSchema = 0 as TypeSysSchema;
    unsafe {
      ts = alloc(sizeof(TypeSysSchema) as usize) as TypeSysSchema;
      ts.kindsPtr = alloc((cap as usize) * 4usize) as i32*;
      ts.flagsPtr = alloc((cap as usize) * 4usize) as i32*;
      ts.sizesPtr = alloc((cap as usize) * 4usize) as i32*;
      ts.basesPtr = alloc((cap as usize) * 4usize) as i32*;
      ts.extrasPtr = alloc((cap as usize) * 4usize) as i32*;
      ts.ctorTagsPtr = alloc((cap as usize) * 4usize) as i32*;
      ts.ctorArg2Ptr = alloc((cap as usize) * 4usize) as i32*;
      // Reserve TypeId 0 as null/invalid sentinel
      ts.kindsPtr[0] = TypeKind.Error as i32;
      ts.flagsPtr[0] = 0;
      ts.sizesPtr[0] = 0;
      ts.basesPtr[0] = 0;
      ts.extrasPtr[0] = 0;
      ts.ctorTagsPtr[0] = TypeCtorTag.None as i32;
      ts.ctorArg2Ptr[0] = 0;
      ts.count = 1;
      ts.cap = cap;
      ts.subtypesPtr = alloc((sCap as usize) * (sizeof(SubtypeEdge) as usize));
      ts.subtypeCount = 0;
      ts.subtypeCap = sCap;
      ts.unifyErrorCount = 0;
    }
    return ts;
  }

  growTypes(): void {
    let nc: i32 = this.cap * 2;
    unsafe {
      let nk = alloc((nc as usize) * 4usize) as i32*;
      let nf = alloc((nc as usize) * 4usize) as i32*;
      let ns = alloc((nc as usize) * 4usize) as i32*;
      let nb = alloc((nc as usize) * 4usize) as i32*;
      let ne = alloc((nc as usize) * 4usize) as i32*;
      let nct = alloc((nc as usize) * 4usize) as i32*;
      let nca2 = alloc((nc as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < this.count; i += 1) {
        nk[i] = this.kindsPtr[i];
        nf[i] = this.flagsPtr[i];
        ns[i] = this.sizesPtr[i];
        nb[i] = this.basesPtr[i];
        ne[i] = this.extrasPtr[i];
        nct[i] = this.ctorTagsPtr[i];
        nca2[i] = this.ctorArg2Ptr[i];
      }
      this.kindsPtr = nk;
      this.flagsPtr = nf;
      this.sizesPtr = ns;
      this.basesPtr = nb;
      this.extrasPtr = ne;
      this.ctorTagsPtr = nct;
      this.ctorArg2Ptr = nca2;
      this.cap = nc;
    }
  }

  allocType(
    kind: i32,
    size: i32,
    baseType: i32,
    extra: i32,
    ctorTag: i32,
    ctorArg2: i32
  ): i32 {
    if ((this as usize) == 0) return TYPE_ID_INVALID;
    if (this.count >= this.cap) this.growTypes();
    let id: i32 = this.count;
    unsafe {
      this.kindsPtr[id] = kind;
      this.flagsPtr[id] = 0;
      this.sizesPtr[id] = size;
      this.basesPtr[id] = baseType;
      this.extrasPtr[id] = extra;
      this.ctorTagsPtr[id] = ctorTag;
      this.ctorArg2Ptr[id] = ctorArg2;
    }
    this.count = id + 1;
    return id;
  }

  allocTypeVar(): i32 {
    return this.allocType(TypeKind.Variable as i32, 0, 0, 0, TypeCtorTag.None as i32, 0);
  }

  allocPointer(baseType: i32): i32 {
    return this.allocType(TypeKind.Pointer as i32, 4, baseType, 0, TypeCtorTag.Pointer as i32, 0);
  }

  allocArray(elemType: i32, length: i32): i32 {
    return this.allocType(TypeKind.Array as i32, length, elemType, length, TypeCtorTag.Array as i32, 0);
  }

  allocFunction(argType: i32, retType: i32): i32 {
    return this.allocType(TypeKind.Function as i32, 4, argType, 0, TypeCtorTag.Function as i32, retType);
  }

  addSubtype(sourceId: i32, targetId: i32): bool {
    if ((this as usize) == 0) return false;
    let sz = sizeof(SubtypeEdge) as usize;
    unsafe {
      if (this.subtypeCount >= this.subtypeCap) {
        let nc: i32 = this.subtypeCap * 2;
        let ns: usize = alloc((nc as usize) * sz);
        for (let i: i32 = 0; i < this.subtypeCount; i += 1) {
          let dst = (ns + (i as usize) * sz) as SubtypeEdge;
          let src = (this.subtypesPtr + (i as usize) * sz) as SubtypeEdge;
          dst.sourceId = src.sourceId;
          dst.targetId = src.targetId;
        }
        this.subtypesPtr = ns;
        this.subtypeCap = nc;
      }
      let idx: i32 = this.subtypeCount;
      let e = (this.subtypesPtr + (idx as usize) * sz) as SubtypeEdge;
      e.sourceId = sourceId;
      e.targetId = targetId;
      this.subtypeCount = idx + 1;
    }
    return true;
  }

  kindOf(typeId: i32): i32 {
    if ((this as usize) == 0 || typeId <= 0 || typeId >= this.count) return TypeKind.Error as i32;
    unsafe {
      return this.kindsPtr[typeId];
    }
  }

  find(typeId: i32): i32 {
    if ((this as usize) == 0 || typeId <= 0 || typeId >= this.count) return 0;
    let varKind = TypeKind.Variable as i32;
    let noneTag = TypeCtorTag.None as i32;
    let root: i32 = typeId;
    unsafe {
      while (true) {
        if (this.kindsPtr[root] != varKind) break;
        if (this.ctorTagsPtr[root] != noneTag) break;
        let parent: i32 = this.basesPtr[root];
        if (parent <= 0 || parent >= this.count) break;
        root = parent;
      }
      let curr: i32 = typeId;
      while (curr != root) {
        if (this.kindsPtr[curr] != varKind) break;
        if (this.ctorTagsPtr[curr] != noneTag) break;
        let parent: i32 = this.basesPtr[curr];
        if (parent <= 0 || parent >= this.count) break;
        this.basesPtr[curr] = root;
        curr = parent;
      }
    }
    return root;
  }

  occursIn(varId: i32, typeId: i32): bool {
    let r: i32 = this.find(typeId);
    if (r == varId) return true;
    if (r <= 0) return false;
    let noneTag = TypeCtorTag.None as i32;
    unsafe {
      let ctor: i32 = this.ctorTagsPtr[r];
      if (ctor != noneTag) {
        let arg1: i32 = this.basesPtr[r];
        let arg2: i32 = this.ctorArg2Ptr[r];
        if (arg1 > 0 && this.occursIn(varId, arg1)) return true;
        if (arg2 > 0 && this.occursIn(varId, arg2)) return true;
      }
    }
    return false;
  }

  unify(t1: i32, t2: i32): bool {
    let r1: i32 = this.find(t1);
    let r2: i32 = this.find(t2);
    if (r1 == r2) return true;
    if (r1 <= 0 || r2 <= 0) return r1 == 0 && r2 == 0;

    let varKind = TypeKind.Variable as i32;
    let noneTag = TypeCtorTag.None as i32;
    unsafe {
      let k1: i32 = this.kindsPtr[r1];
      let k2: i32 = this.kindsPtr[r2];
      let c1: i32 = this.ctorTagsPtr[r1];
      let c2: i32 = this.ctorTagsPtr[r2];

      if (k1 == varKind && c1 == noneTag) {
        if (c2 != noneTag && this.occursIn(r1, r2)) {
          this.unifyErrorCount = this.unifyErrorCount + 1;
          return false;
        }
        this.basesPtr[r1] = r2;
        return true;
      }
      if (k2 == varKind && c2 == noneTag) {
        if (c1 != noneTag && this.occursIn(r2, r1)) {
          this.unifyErrorCount = this.unifyErrorCount + 1;
          return false;
        }
        this.basesPtr[r2] = r1;
        return true;
      }

      if (c1 != noneTag && c2 != noneTag) {
        if (c1 != c2) {
          this.unifyErrorCount = this.unifyErrorCount + 1;
          return false;
        }
        let a11: i32 = this.basesPtr[r1];
        let a12: i32 = this.basesPtr[r2];
        if (!this.unify(a11, a12)) return false;
        let a21: i32 = this.ctorArg2Ptr[r1];
        let a22: i32 = this.ctorArg2Ptr[r2];
        if (a21 > 0 || a22 > 0) {
          if (!this.unify(a21, a22)) return false;
        }
        if (k2 == varKind) this.basesPtr[r2] = r1;
        return true;
      }

      if (k1 == k2 && this.basesPtr[r1] == this.basesPtr[r2] && this.sizesPtr[r1] == this.sizesPtr[r2]) {
        return true;
      }
    }
    this.unifyErrorCount = this.unifyErrorCount + 1;
    return false;
  }

  isAssignableTo(targetId: i32, sourceId: i32): bool {
    let t: i32 = this.find(targetId);
    let s: i32 = this.find(sourceId);
    if (t == s) return true;

    let sz = sizeof(SubtypeEdge) as usize;
    unsafe {
      for (let i: i32 = 0; i < this.subtypeCount; i += 1) {
        let e = (this.subtypesPtr + (i as usize) * sz) as SubtypeEdge;
        if (e.sourceId == s && e.targetId == t) return true;
      }
    }

    let tKind: i32 = this.kindOf(t);
    let sKind: i32 = this.kindOf(s);
    if (tKind == (TypeKind.Error as i32) || sKind == (TypeKind.Error as i32)) return true;
    if (tKind == (TypeKind.Pointer as i32) && sKind == (TypeKind.Pointer as i32)) {
      let tBase: i32 = 0;
      let sBase: i32 = 0;
      unsafe {
        tBase = this.basesPtr[t];
        sBase = this.basesPtr[s];
      }
      return this.isAssignableTo(tBase, sBase);
    }
    return false;
  }
}

export struct IntervalPair {
  lo: f64;
  hi: f64;
}

export struct DualPair {
  val: f64;
  deriv: f64;
}

export struct McCormickBounds {
  xLo: f64;
  xHi: f64;
  yLo: f64;
  yHi: f64;
  convexLo: f64;
  concaveHi: f64;
}

export class TransformMixin {
  kind: i32;
  noiseCounter: i32;
  opMask: u32;

  static create(kind: i32): TransformMixin {
    let m: TransformMixin = 0 as TransformMixin;
    unsafe {
      m = alloc(sizeof(TransformMixin) as usize) as TransformMixin;
      m.kind = kind;
      m.noiseCounter = 0;
      m.opMask = 0xFFFFFFFF as u32;
    }
    return m;
  }

  nextNoiseSymbol(): i32 {
    this.noiseCounter = this.noiseCounter + 1;
    return this.noiseCounter;
  }

  evalIntervalBinary(op: i32, a: IntervalPair, b: IntervalPair): IntervalPair {
    let lo: f64 = a.lo;
    let hi: f64 = a.hi;
    if (op == (TransformOpKind.Add as i32)) {
      lo = a.lo + b.lo;
      hi = a.hi + b.hi;
    } else if (op == (TransformOpKind.Sub as i32)) {
      lo = a.lo - b.hi;
      hi = a.hi - b.lo;
    } else if (op == (TransformOpKind.Mul as i32)) {
      let p00 = a.lo * b.lo;
      let p01 = a.lo * b.hi;
      let p10 = a.hi * b.lo;
      let p11 = a.hi * b.hi;
      lo = min(min(p00, p01), min(p10, p11));
      hi = max(max(p00, p01), max(p10, p11));
    } else if (op == (TransformOpKind.Div as i32)) {
      if (b.lo <= 0.0 && b.hi >= 0.0) {
        lo = -1.0e308;
        hi = 1.0e308;
      } else {
        let q00 = a.lo / b.lo;
        let q01 = a.lo / b.hi;
        let q10 = a.hi / b.lo;
        let q11 = a.hi / b.hi;
        lo = min(min(q00, q01), min(q10, q11));
        hi = max(max(q00, q01), max(q10, q11));
      }
    }
    return IntervalPair { lo: lo, hi: hi };
  }

  evalIntervalUnary(op: i32, a: IntervalPair): IntervalPair {
    let lo: f64 = a.lo;
    let hi: f64 = a.hi;
    if (op == (TransformOpKind.Neg as i32)) {
      lo = -a.hi;
      hi = -a.lo;
    } else if (op == (TransformOpKind.Sin as i32) || op == (TransformOpKind.Cos as i32)) {
      lo = -1.0;
      hi = 1.0;
    } else if (op == (TransformOpKind.Exp as i32)) {
      lo = exp(a.lo);
      hi = exp(a.hi);
    } else if (op == (TransformOpKind.Relu as i32)) {
      lo = a.lo if a.lo > 0.0 else 0.0;
      hi = a.hi if a.hi > 0.0 else 0.0;
    } else if (op == (TransformOpKind.Sigmoid as i32)) {
      lo = sigmoidF64(a.lo);
      hi = sigmoidF64(a.hi);
    } else if (op == (TransformOpKind.Tanh as i32)) {
      lo = tanh(a.lo);
      hi = tanh(a.hi);
    } else if (op == (TransformOpKind.Sqrt as i32)) {
      lo = sqrt(a.lo) if a.lo > 0.0 else 0.0;
      hi = sqrt(a.hi) if a.hi > 0.0 else 0.0;
    }
    return IntervalPair { lo: lo, hi: hi };
  }

  evalMcCormickMul(
    x: f64,
    y: f64,
    xLo: f64,
    xHi: f64,
    yLo: f64,
    yHi: f64
  ): McCormickBounds {
    let cv1 = xLo * y + x * yLo - xLo * yLo;
    let cv2 = xHi * y + x * yHi - xHi * yHi;
    let cc1 = xHi * y + x * yLo - xHi * yLo;
    let cc2 = x * yHi + xLo * y - xLo * yHi;
    return McCormickBounds {
      xLo: xLo,
      xHi: xHi,
      yLo: yLo,
      yHi: yHi,
      convexLo: max(cv1, cv2),
      concaveHi: min(cc1, cc2),
    };
  }

  evalTangentBinary(op: i32, a: DualPair, b: DualPair): DualPair {
    let v: f64 = a.val;
    let dv: f64 = a.deriv;
    if (op == (TransformOpKind.Add as i32)) {
      v = a.val + b.val;
      dv = a.deriv + b.deriv;
    } else if (op == (TransformOpKind.Sub as i32)) {
      v = a.val - b.val;
      dv = a.deriv - b.deriv;
    } else if (op == (TransformOpKind.Mul as i32)) {
      v = a.val * b.val;
      dv = a.val * b.deriv + b.val * a.deriv;
    } else if (op == (TransformOpKind.Div as i32)) {
      v = a.val / b.val;
      dv = (a.deriv * b.val - a.val * b.deriv) / (b.val * b.val);
    }
    return DualPair { val: v, deriv: dv };
  }

  evalTangentUnary(op: i32, a: DualPair): DualPair {
    let v: f64 = a.val;
    let dv: f64 = a.deriv;
    if (op == (TransformOpKind.Neg as i32)) {
      v = -a.val;
      dv = -a.deriv;
    } else if (op == (TransformOpKind.Sin as i32)) {
      v = sin(a.val);
      dv = cos(a.val) * a.deriv;
    } else if (op == (TransformOpKind.Cos as i32)) {
      v = cos(a.val);
      dv = -sin(a.val) * a.deriv;
    } else if (op == (TransformOpKind.Exp as i32)) {
      let e = exp(a.val);
      v = e;
      dv = e * a.deriv;
    } else if (op == (TransformOpKind.Sqrt as i32)) {
      let s = sqrt(a.val);
      v = s;
      dv = a.deriv / (2.0 * s);
    } else if (op == (TransformOpKind.Relu as i32)) {
      v = a.val if a.val > 0.0 else 0.0;
      dv = a.deriv if a.val > 0.0 else 0.0;
    } else if (op == (TransformOpKind.Sigmoid as i32)) {
      let sig = sigmoidF64(a.val);
      v = sig;
      dv = sig * (1.0 - sig) * a.deriv;
    } else if (op == (TransformOpKind.Tanh as i32)) {
      let th = tanh(a.val);
      v = th;
      dv = (1.0 - th * th) * a.deriv;
    }
    return DualPair { val: v, deriv: dv };
  }

  evalAdjointMul(a: f64, b: f64, adjoint: f64): DualPair {
    return DualPair { val: adjoint * b, deriv: adjoint * a };
  }

  evalSparsityOr(a: i32, b: i32): i32 {
    return 1 if (a != 0 || b != 0) else 0;
  }
}

export class WritebackEdit {
  startOffset: i32;
  endOffset: i32;
  newTextPtr: usize;
  newTextLen: i32;
}

export class WritebackSpec {
  mode: i32;
  valueFieldPtr: usize;
  valueFieldLen: i32;
  operatorPtr: usize;
  operatorLen: i32;
  templatePtr: usize;
  templateLen: i32;
  editsPtr: usize;
  editCount: i32;
  editCap: i32;

  static create(mode: i32, valueFieldPtr: usize, valueFieldLen: i32): WritebackSpec {
    let cap: i32 = 16;
    let wb: WritebackSpec = 0 as WritebackSpec;
    unsafe {
      wb = alloc(sizeof(WritebackSpec) as usize) as WritebackSpec;
      wb.mode = mode;
      wb.valueFieldPtr = valueFieldPtr;
      wb.valueFieldLen = valueFieldLen;
      wb.operatorPtr = 0;
      wb.operatorLen = 0;
      wb.templatePtr = 0;
      wb.templateLen = 0;
      wb.editsPtr = alloc((cap as usize) * (sizeof(WritebackEdit) as usize));
      wb.editCount = 0;
      wb.editCap = cap;
    }
    return wb;
  }

  setTemplate(tplPtr: usize, tplLen: i32): void {
    this.templatePtr = tplPtr;
    this.templateLen = tplLen;
  }

  addEdit(startOffset: i32, endOffset: i32, newTextPtr: usize, newTextLen: i32): bool {
    if ((this as usize) == 0) return false;
    let sz = sizeof(WritebackEdit) as usize;
    unsafe {
      if (this.editCount >= this.editCap) {
        let nc: i32 = this.editCap * 2;
        let ne: usize = alloc((nc as usize) * sz);
        for (let i: i32 = 0; i < this.editCount; i += 1) {
          let dst = (ne + (i as usize) * sz) as WritebackEdit;
          let src = (this.editsPtr + (i as usize) * sz) as WritebackEdit;
          dst.startOffset = src.startOffset;
          dst.endOffset = src.endOffset;
          dst.newTextPtr = src.newTextPtr;
          dst.newTextLen = src.newTextLen;
        }
        this.editsPtr = ne;
        this.editCap = nc;
      }
      let idx: i32 = this.editCount;
      let ed = (this.editsPtr + (idx as usize) * sz) as WritebackEdit;
      ed.startOffset = startOffset;
      ed.endOffset = endOffset;
      ed.newTextPtr = newTextPtr;
      ed.newTextLen = newTextLen if newTextLen > 0 else 0;
      this.editCount = idx + 1;
    }
    return true;
  }

  clearEdits(): void {
    if ((this as usize) != 0) this.editCount = 0;
  }

  @alloc(ManualScratch)
  applyEdits(srcPtr: usize, srcLen: i32, outBuf: ByteBuffer): i32 {
    if ((this as usize) == 0 || (outBuf as usize) == 0) return 0;
    let n: i32 = this.editCount;
    if (n == 0) {
      if (srcPtr != 0 && srcLen > 0) {
        unsafe { outBuf.writeBytes(srcPtr as u8*, srcLen as isize); }
      }
      return outBuf.len as i32;
    }

    let sz = sizeof(WritebackEdit) as usize;
    let scMk: usize = scratchMark();
    unsafe {
      let order = scratchAlloc((n as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < n; i += 1) order[i] = i;
      for (let i: i32 = 1; i < n; i += 1) {
        let key: i32 = order[i];
        let keyStart: i32 = ((this.editsPtr + (key as usize) * sz) as WritebackEdit).startOffset;
        let j: i32 = i - 1;
        while (j >= 0) {
          let curStart: i32 = ((this.editsPtr + (order[j] as usize) * sz) as WritebackEdit).startOffset;
          if (curStart <= keyStart) break;
          order[j + 1] = order[j];
          j -= 1;
        }
        order[j + 1] = key;
      }

      let cursor: i32 = 0;
      for (let i: i32 = 0; i < n; i += 1) {
        let ed = (this.editsPtr + (order[i] as usize) * sz) as WritebackEdit;
        let st: i32 = 0 if ed.startOffset < 0 else (srcLen if ed.startOffset > srcLen else ed.startOffset);
        let en: i32 = st if ed.endOffset < st else (srcLen if ed.endOffset > srcLen else ed.endOffset);
        if (st < cursor) continue;
        if (st > cursor && srcPtr != 0) {
          outBuf.writeBytes((srcPtr + (cursor as usize)) as u8*, (st - cursor) as isize);
        }
        if (ed.newTextLen > 0 && ed.newTextPtr != 0) {
          outBuf.writeBytes(ed.newTextPtr as u8*, ed.newTextLen as isize);
        }
        cursor = en;
      }
      if (cursor < srcLen && srcPtr != 0) {
        outBuf.writeBytes((srcPtr + (cursor as usize)) as u8*, (srcLen - cursor) as isize);
      }
    }
    scratchReset(scMk);
    return outBuf.len as i32;
  }
}

export class TabularColumnSpec {
  id: i32;
  namePtr: usize;
  nameLen: i32;
  headerPtr: usize;
  headerLen: i32;
  colType: i32;
  editable: bool;
  hidden: bool;
  sortable: bool;
  filterable: bool;
  writebackMode: i32;
}

export class TabularCell {
  rowId: i32;
  colId: i32;
  valPtr: usize;
  valLen: i32;
  startOffset: i32;
  endOffset: i32;
  valid: bool;
}

function isNumericSlice(p: usize, len: i32): bool {
  if (p == 0 || len <= 0) return true;
  unsafe {
    let bytes = p as u8*;
    let i: i32 = 0;
    while (i < len && ((bytes[i] as i32) == 32 || (bytes[i] as i32) == 9)) i += 1;
    if (i >= len) return true;
    if ((bytes[i] as i32) == 45 || (bytes[i] as i32) == 43) i += 1;
    let seenDigit: bool = false;
    let seenDot: bool = false;
    while (i < len) {
      let c: i32 = bytes[i] as i32;
      if (isAsciiDigit(c as u8)) {
        seenDigit = true;
      } else if (c == 46 && !seenDot) {
        seenDot = true;
      } else if (c == 32 || c == 9) {
        break;
      } else {
        return false;
      }
      i += 1;
    }
    return seenDigit;
  }
}

export class TabularSchema {
  sheetIdPtr: usize;
  sheetIdLen: i32;
  sheetKind: i32;
  colsPtr: usize;
  colCount: i32;
  colCap: i32;
  cellsPtr: usize;
  cellCount: i32;
  cellCap: i32;
  rowCount: i32;

  static create(sheetIdPtr: usize, sheetIdLen: i32, kind: i32): TabularSchema {
    let cCap: i32 = 16;
    let cellCap: i32 = 64;
    let ts: TabularSchema = 0 as TabularSchema;
    unsafe {
      ts = alloc(sizeof(TabularSchema) as usize) as TabularSchema;
      ts.sheetIdPtr = sheetIdPtr;
      ts.sheetIdLen = sheetIdLen;
      ts.sheetKind = kind;
      ts.colsPtr = alloc((cCap as usize) * (sizeof(TabularColumnSpec) as usize));
      ts.colCount = 0;
      ts.colCap = cCap;
      ts.cellsPtr = alloc((cellCap as usize) * (sizeof(TabularCell) as usize));
      ts.cellCount = 0;
      ts.cellCap = cellCap;
      ts.rowCount = 0;
    }
    return ts;
  }

  addColumn(
    namePtr: usize,
    nameLen: i32,
    headerPtr: usize,
    headerLen: i32,
    colType: i32,
    editable: bool,
    writebackMode: i32
  ): i32 {
    if ((this as usize) == 0) return -1;
    let sz = sizeof(TabularColumnSpec) as usize;
    let cid: i32 = this.colCount;
    unsafe {
      if (this.colCount >= this.colCap) {
        let nc: i32 = this.colCap * 2;
        let nCols: usize = alloc((nc as usize) * sz);
        for (let i: i32 = 0; i < this.colCount; i += 1) {
          let dst = (nCols + (i as usize) * sz) as TabularColumnSpec;
          let src = (this.colsPtr + (i as usize) * sz) as TabularColumnSpec;
          dst.id = src.id;
          dst.namePtr = src.namePtr;
          dst.nameLen = src.nameLen;
          dst.headerPtr = src.headerPtr;
          dst.headerLen = src.headerLen;
          dst.colType = src.colType;
          dst.editable = src.editable;
          dst.hidden = src.hidden;
          dst.sortable = src.sortable;
          dst.filterable = src.filterable;
          dst.writebackMode = src.writebackMode;
        }
        this.colsPtr = nCols;
        this.colCap = nc;
      }
      let col = (this.colsPtr + (cid as usize) * sz) as TabularColumnSpec;
      col.id = cid;
      col.namePtr = namePtr;
      col.nameLen = nameLen;
      col.headerPtr = headerPtr;
      col.headerLen = headerLen;
      col.colType = colType;
      col.editable = editable;
      col.hidden = false;
      col.sortable = true;
      col.filterable = true;
      col.writebackMode = writebackMode;
    }
    this.colCount = cid + 1;
    return cid;
  }

  addRow(): i32 {
    if ((this as usize) == 0) return -1;
    let rid: i32 = this.rowCount;
    this.rowCount = rid + 1;
    return rid;
  }

  findCellIndex(rowId: i32, colId: i32): i32 {
    let sz = sizeof(TabularCell) as usize;
    unsafe {
      for (let i: i32 = 0; i < this.cellCount; i += 1) {
        let c = (this.cellsPtr + (i as usize) * sz) as TabularCell;
        if (c.rowId == rowId && c.colId == colId) return i;
      }
    }
    return -1;
  }

  setCell(
    rowId: i32,
    colId: i32,
    valPtr: usize,
    valLen: i32,
    startOffset: i32,
    endOffset: i32
  ): bool {
    if ((this as usize) == 0) return false;
    let sz = sizeof(TabularCell) as usize;
    let idx: i32 = this.findCellIndex(rowId, colId);
    unsafe {
      if (idx < 0) {
        if (this.cellCount >= this.cellCap) {
          let nc: i32 = this.cellCap * 2;
          let nCells: usize = alloc((nc as usize) * sz);
          for (let i: i32 = 0; i < this.cellCount; i += 1) {
            let dst = (nCells + (i as usize) * sz) as TabularCell;
            let src = (this.cellsPtr + (i as usize) * sz) as TabularCell;
            dst.rowId = src.rowId;
            dst.colId = src.colId;
            dst.valPtr = src.valPtr;
            dst.valLen = src.valLen;
            dst.startOffset = src.startOffset;
            dst.endOffset = src.endOffset;
            dst.valid = src.valid;
          }
          this.cellsPtr = nCells;
          this.cellCap = nc;
        }
        idx = this.cellCount;
        this.cellCount = idx + 1;
      }
      let cell = (this.cellsPtr + (idx as usize) * sz) as TabularCell;
      cell.rowId = rowId;
      cell.colId = colId;
      cell.valPtr = valPtr;
      cell.valLen = valLen;
      cell.startOffset = startOffset;
      cell.endOffset = endOffset;
      cell.valid = true;
    }
    let ok: bool = this.validateCell(rowId, colId);
    unsafe {
      ((this.cellsPtr + (idx as usize) * sz) as TabularCell).valid = ok;
    }
    return ok;
  }

  validateCell(rowId: i32, colId: i32): bool {
    let cIdx: i32 = this.findCellIndex(rowId, colId);
    if (cIdx < 0) return true;
    if (colId < 0 || colId >= this.colCount) return false;
    let valid: bool = true;
    unsafe {
      let cell = (this.cellsPtr + (cIdx as usize) * (sizeof(TabularCell) as usize)) as TabularCell;
      let col = (this.colsPtr + (colId as usize) * (sizeof(TabularColumnSpec) as usize)) as TabularColumnSpec;
      if (col.colType == (TabularColumnType.Number as i32)) {
        valid = isNumericSlice(cell.valPtr, cell.valLen);
      }
      cell.valid = valid;
    }
    return valid;
  }

  updateCellWriteback(
    rowId: i32,
    colId: i32,
    newValPtr: usize,
    newValLen: i32,
    wb: WritebackSpec
  ): bool {
    if ((this as usize) == 0 || (wb as usize) == 0 || colId < 0 || colId >= this.colCount) return false;
    let editable: bool = false;
    unsafe {
      editable = ((this.colsPtr + (colId as usize) * (sizeof(TabularColumnSpec) as usize)) as TabularColumnSpec).editable;
    }
    if (!editable) return false;
    let cIdx: i32 = this.findCellIndex(rowId, colId);
    if (cIdx < 0) return false;
    let st: i32 = 0;
    let en: i32 = 0;
    unsafe {
      let oldCell = (this.cellsPtr + (cIdx as usize) * (sizeof(TabularCell) as usize)) as TabularCell;
      st = oldCell.startOffset;
      en = oldCell.endOffset;
    }
    if (st < 0 || en < st) return false;
    if (!wb.addEdit(st, en, newValPtr, newValLen)) return false;
    unsafe {
      let cell = (this.cellsPtr + (cIdx as usize) * (sizeof(TabularCell) as usize)) as TabularCell;
      cell.valPtr = newValPtr;
      cell.valLen = newValLen;
    }
    return this.validateCell(rowId, colId);
  }

  exportCsv(outBuf: ByteBuffer): i32 {
    if ((this as usize) == 0 || (outBuf as usize) == 0) return 0;
    let colSz = sizeof(TabularColumnSpec) as usize;
    let cellSz = sizeof(TabularCell) as usize;
    let firstCol: bool = true;
    unsafe {
      for (let ci: i32 = 0; ci < this.colCount; ci += 1) {
        let col = (this.colsPtr + (ci as usize) * colSz) as TabularColumnSpec;
        if (col.hidden) continue;
        if (!firstCol) outBuf.writeByte(44);
        firstCol = false;
        outBuf.writeBytes(col.headerPtr as u8*, col.headerLen as isize);
      }
      outBuf.writeByte(10);

      for (let ri: i32 = 0; ri < this.rowCount; ri += 1) {
        let firstCell: bool = true;
        for (let ci: i32 = 0; ci < this.colCount; ci += 1) {
          let col = (this.colsPtr + (ci as usize) * colSz) as TabularColumnSpec;
          if (col.hidden) continue;
          if (!firstCell) outBuf.writeByte(44);
          firstCell = false;
          let idx: i32 = this.findCellIndex(ri, ci);
          if (idx >= 0) {
            let cell = (this.cellsPtr + (idx as usize) * cellSz) as TabularCell;
            let needsQuote: bool = false;
            let bp = cell.valPtr as u8*;
            for (let k: i32 = 0; k < cell.valLen; k += 1) {
              let ch: i32 = bp[k] as i32;
              if (ch == 44 || ch == 34 || ch == 10 || ch == 13) {
                needsQuote = true;
                break;
              }
            }
            if (needsQuote) {
              outBuf.writeByte(34);
              for (let k: i32 = 0; k < cell.valLen; k += 1) {
                let ch: i32 = bp[k] as i32;
                if (ch == 34) outBuf.writeByte(34);
                outBuf.writeByte(ch);
              }
              outBuf.writeByte(34);
            } else {
              outBuf.writeBytes(bp, cell.valLen as isize);
            }
          }
        }
        outBuf.writeByte(10);
      }
    }
    return outBuf.len as i32;
  }

  exportTsv(outBuf: ByteBuffer): i32 {
    if ((this as usize) == 0 || (outBuf as usize) == 0) return 0;
    let colSz = sizeof(TabularColumnSpec) as usize;
    let cellSz = sizeof(TabularCell) as usize;
    let firstCol: bool = true;
    unsafe {
      for (let ci: i32 = 0; ci < this.colCount; ci += 1) {
        let col = (this.colsPtr + (ci as usize) * colSz) as TabularColumnSpec;
        if (col.hidden) continue;
        if (!firstCol) outBuf.writeByte(9);
        firstCol = false;
        outBuf.writeBytes(col.headerPtr as u8*, col.headerLen as isize);
      }
      outBuf.writeByte(10);

      for (let ri: i32 = 0; ri < this.rowCount; ri += 1) {
        let firstCell: bool = true;
        for (let ci: i32 = 0; ci < this.colCount; ci += 1) {
          let col = (this.colsPtr + (ci as usize) * colSz) as TabularColumnSpec;
          if (col.hidden) continue;
          if (!firstCell) outBuf.writeByte(9);
          firstCell = false;
          let idx: i32 = this.findCellIndex(ri, ci);
          if (idx >= 0) {
            let cell = (this.cellsPtr + (idx as usize) * cellSz) as TabularCell;
            let bp = cell.valPtr as u8*;
            for (let k: i32 = 0; k < cell.valLen; k += 1) {
              let ch: i32 = bp[k] as i32;
              if (ch == 9 || ch == 10 || ch == 13) outBuf.writeByte(32);
              else outBuf.writeByte(ch);
            }
          }
        }
        outBuf.writeByte(10);
      }
    }
    return outBuf.len as i32;
  }
}
