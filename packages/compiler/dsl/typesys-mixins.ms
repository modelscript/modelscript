// SPDX-License-Identifier: AGPL-3.0-or-later
// Hindley-Milner Type System Schema, Mathematical Transform Mixins, Tabular & Writeback Schemas.
// Ported from packages/dsl/src/codegen/{typesys.ts,transform_mixins.ts} and dsl/{tabular-types,writeback-types}.ts.

import { stdAlloc } from "../std/alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../std/alloc/scratch-pool";
import { cosF64, expF64, fmax, fmin, sigmoidF64, sinF64, sqrtF64, tanhF64 } from "../std/math/elementary";
import { StdBuf, stdBufByte, stdBufLen, stdBufSlice, stdBufStr } from "../std/text/buf";

export newtype TypeId = i32;
export newtype ColId = i32;
export newtype RowId = i32;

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

export struct SubtypeEdge {
  sourceId: TypeId;
  targetId: TypeId;
}

@no_gc
function isErrorKind(k: TypeKind): bool {
  let r: bool = false;
  match (k) {
    Error => { r = true; },
    _ => { r = false; }
  }
  return r;
}

@no_gc
function isVarKind(k: TypeKind): bool {
  let r: bool = false;
  match (k) {
    Variable => { r = true; },
    _ => { r = false; }
  }
  return r;
}

@no_gc
function isPointerKind(k: TypeKind): bool {
  let r: bool = false;
  match (k) {
    Pointer => { r = true; },
    _ => { r = false; }
  }
  return r;
}

@no_gc
function isCtorNone(t: TypeCtorTag): bool {
  let r: bool = false;
  match (t) {
    None => { r = true; },
    _ => { r = false; }
  }
  return r;
}

// SoA Hindley-Milner Type Arena with Union-Find, Occurs Check, Unification, and Subtyping
export struct TypeSysSchema {
  kindsPtr: ptr<TypeKind>;
  flagsPtr: ptr<i32>;
  sizesPtr: ptr<i32>;
  basesPtr: ptr<i32>;
  extrasPtr: ptr<i32>;
  ctorTagsPtr: ptr<TypeCtorTag>;
  ctorArg2Ptr: ptr<i32>;
  count: i32;
  cap: i32;
  subtypesPtr: ptr<SubtypeEdge>;
  subtypeCount: i32;
  subtypeCap: i32;
  unifyErrorCount: i32;

  fn create(initCap: i32): ptr<TypeSysSchema> {
    let cap: i32 = initCap > 16 ? initCap : 128;
    let sCap: i32 = 64;
    let ts: ptr<TypeSysSchema> = stdAlloc(sizeof(TypeSysSchema) as i32) as ptr<TypeSysSchema>;
    ts.kindsPtr = stdAlloc(cap * 4) as ptr<TypeKind>;
    ts.flagsPtr = stdAlloc(cap * 4) as ptr<i32>;
    ts.sizesPtr = stdAlloc(cap * 4) as ptr<i32>;
    ts.basesPtr = stdAlloc(cap * 4) as ptr<i32>;
    ts.extrasPtr = stdAlloc(cap * 4) as ptr<i32>;
    ts.ctorTagsPtr = stdAlloc(cap * 4) as ptr<TypeCtorTag>;
    ts.ctorArg2Ptr = stdAlloc(cap * 4) as ptr<i32>;
    // Reserve TypeId(0) as null/invalid sentinel
    ts.kindsPtr[0] = TypeKind.Error;
    ts.flagsPtr[0] = 0;
    ts.sizesPtr[0] = 0;
    ts.basesPtr[0] = 0;
    ts.extrasPtr[0] = 0;
    ts.ctorTagsPtr[0] = TypeCtorTag.None;
    ts.ctorArg2Ptr[0] = 0;
    ts.count = 1;
    ts.cap = cap;
    ts.subtypesPtr = stdAlloc(sCap * (sizeof(SubtypeEdge) as i32)) as ptr<SubtypeEdge>;
    ts.subtypeCount = 0;
    ts.subtypeCap = sCap;
    ts.unifyErrorCount = 0;
    return ts;
  }

  fn growTypes(self: ptr<TypeSysSchema>): void {
    let nc: i32 = self.cap * 2;
    let nk: ptr<TypeKind> = stdAlloc(nc * 4) as ptr<TypeKind>;
    let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let ne: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nct: ptr<TypeCtorTag> = stdAlloc(nc * 4) as ptr<TypeCtorTag>;
    let nca2: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < self.count; i += 1) {
      nk[i] = self.kindsPtr[i];
      nf[i] = self.flagsPtr[i];
      ns[i] = self.sizesPtr[i];
      nb[i] = self.basesPtr[i];
      ne[i] = self.extrasPtr[i];
      nct[i] = self.ctorTagsPtr[i];
      nca2[i] = self.ctorArg2Ptr[i];
    }
    self.kindsPtr = nk;
    self.flagsPtr = nf;
    self.sizesPtr = ns;
    self.basesPtr = nb;
    self.extrasPtr = ne;
    self.ctorTagsPtr = nct;
    self.ctorArg2Ptr = nca2;
    self.cap = nc;
  }

  fn allocType(
    self: ptr<TypeSysSchema>,
    kind: TypeKind,
    size: i32,
    baseType: TypeId,
    extra: i32,
    ctorTag: TypeCtorTag,
    ctorArg2: TypeId
  ): TypeId {
    if ((self as usize) == 0) return 0 as TypeId;
    if (self.count >= self.cap) self.growTypes();
    let id: i32 = self.count;
    self.kindsPtr[id] = kind;
    self.flagsPtr[id] = 0;
    self.sizesPtr[id] = size;
    self.basesPtr[id] = baseType as i32;
    self.extrasPtr[id] = extra;
    self.ctorTagsPtr[id] = ctorTag;
    self.ctorArg2Ptr[id] = ctorArg2 as i32;
    self.count = id + 1;
    return id as TypeId;
  }

  fn allocTypeVar(self: ptr<TypeSysSchema>): TypeId {
    return self.allocType(TypeKind.Variable, 0, 0 as TypeId, 0, TypeCtorTag.None, 0 as TypeId);
  }

  fn allocPointer(self: ptr<TypeSysSchema>, baseType: TypeId): TypeId {
    return self.allocType(TypeKind.Pointer, 4, baseType, 0, TypeCtorTag.Pointer, 0 as TypeId);
  }

  fn allocArray(self: ptr<TypeSysSchema>, elemType: TypeId, length: i32): TypeId {
    return self.allocType(TypeKind.Array, length, elemType, length, TypeCtorTag.Array, 0 as TypeId);
  }

  fn allocFunction(self: ptr<TypeSysSchema>, argType: TypeId, retType: TypeId): TypeId {
    return self.allocType(TypeKind.Function, 4, argType, 0, TypeCtorTag.Function, retType);
  }

  fn addSubtype(self: ptr<TypeSysSchema>, sourceId: TypeId, targetId: TypeId): bool {
    if ((self as usize) == 0) return false;
    if (self.subtypeCount >= self.subtypeCap) {
      let nc: i32 = self.subtypeCap * 2;
      let ns: ptr<SubtypeEdge> = stdAlloc(nc * (sizeof(SubtypeEdge) as i32)) as ptr<SubtypeEdge>;
      for (let i: i32 = 0; i < self.subtypeCount; i += 1) ns[i] = self.subtypesPtr[i];
      self.subtypesPtr = ns;
      self.subtypeCap = nc;
    }
    let idx: i32 = self.subtypeCount;
    self.subtypesPtr[idx] = SubtypeEdge { sourceId: sourceId, targetId: targetId };
    self.subtypeCount = idx + 1;
    return true;
  }

  fn kindOf(self: ptr<TypeSysSchema>, typeId: TypeId): TypeKind {
    let idx: i32 = typeId as i32;
    if ((self as usize) == 0 || idx <= 0 || idx >= self.count) return TypeKind.Error;
    return self.kindsPtr[idx];
  }

  fn find(self: ptr<TypeSysSchema>, typeId: TypeId): TypeId {
    let idx: i32 = typeId as i32;
    if ((self as usize) == 0 || idx <= 0 || idx >= self.count) return 0 as TypeId;
    let root: i32 = idx;
    while (true) {
      if (!isVarKind(self.kindsPtr[root])) break;
      if (!isCtorNone(self.ctorTagsPtr[root])) break;
      let parent: i32 = self.basesPtr[root];
      if (parent <= 0 || parent >= self.count) break;
      root = parent;
    }
    let curr: i32 = idx;
    while (curr != root) {
      if (!isVarKind(self.kindsPtr[curr])) break;
      if (!isCtorNone(self.ctorTagsPtr[curr])) break;
      let parent: i32 = self.basesPtr[curr];
      if (parent <= 0 || parent >= self.count) break;
      self.basesPtr[curr] = root;
      curr = parent;
    }
    return root as TypeId;
  }

  fn occursIn(self: ptr<TypeSysSchema>, varId: TypeId, typeId: TypeId): bool {
    let root: TypeId = self.find(typeId);
    let r: i32 = root as i32;
    if (r == (varId as i32)) return true;
    if (r <= 0) return false;
    let ctor: TypeCtorTag = self.ctorTagsPtr[r];
    if (!isCtorNone(ctor)) {
      let arg1: i32 = self.basesPtr[r];
      let arg2: i32 = self.ctorArg2Ptr[r];
      if (arg1 > 0 && self.occursIn(varId, arg1 as TypeId)) return true;
      if (arg2 > 0 && self.occursIn(varId, arg2 as TypeId)) return true;
    }
    return false;
  }

  fn unify(self: ptr<TypeSysSchema>, t1: TypeId, t2: TypeId): bool {
    let root1: TypeId = self.find(t1);
    let root2: TypeId = self.find(t2);
    let r1: i32 = root1 as i32;
    let r2: i32 = root2 as i32;
    if (r1 == r2) return true;
    if (r1 <= 0 || r2 <= 0) return r1 == 0 && r2 == 0;

    let k1: TypeKind = self.kindsPtr[r1];
    let k2: TypeKind = self.kindsPtr[r2];
    let c1: TypeCtorTag = self.ctorTagsPtr[r1];
    let c2: TypeCtorTag = self.ctorTagsPtr[r2];

    if (isVarKind(k1) && isCtorNone(c1)) {
      if (!isCtorNone(c2) && self.occursIn(root1, root2)) {
        self.unifyErrorCount = self.unifyErrorCount + 1;
        return false;
      }
      self.basesPtr[r1] = r2;
      return true;
    }
    if (isVarKind(k2) && isCtorNone(c2)) {
      if (!isCtorNone(c1) && self.occursIn(root2, root1)) {
        self.unifyErrorCount = self.unifyErrorCount + 1;
        return false;
      }
      self.basesPtr[r2] = r1;
      return true;
    }

    if (!isCtorNone(c1) && !isCtorNone(c2)) {
      if ((c1 as i32) != (c2 as i32)) {
        self.unifyErrorCount = self.unifyErrorCount + 1;
        return false;
      }
      let a11: i32 = self.basesPtr[r1];
      let a12: i32 = self.basesPtr[r2];
      if (!self.unify(a11 as TypeId, a12 as TypeId)) return false;
      let a21: i32 = self.ctorArg2Ptr[r1];
      let a22: i32 = self.ctorArg2Ptr[r2];
      if (a21 > 0 || a22 > 0) {
        if (!self.unify(a21 as TypeId, a22 as TypeId)) return false;
      }
      if (isVarKind(k2)) self.basesPtr[r2] = r1;
      return true;
    }

    if ((k1 as i32) == (k2 as i32) && self.basesPtr[r1] == self.basesPtr[r2] && self.sizesPtr[r1] == self.sizesPtr[r2]) {
      return true;
    }
    self.unifyErrorCount = self.unifyErrorCount + 1;
    return false;
  }

  fn isAssignableTo(self: ptr<TypeSysSchema>, targetId: TypeId, sourceId: TypeId): bool {
    let t: TypeId = self.find(targetId);
    let s: TypeId = self.find(sourceId);
    if ((t as i32) == (s as i32)) return true;

    for (let i: i32 = 0; i < self.subtypeCount; i += 1) {
      let e: SubtypeEdge = self.subtypesPtr[i];
      if ((e.sourceId as i32) == (s as i32) && (e.targetId as i32) == (t as i32)) return true;
    }

    let tKind: TypeKind = self.kindOf(t);
    let sKind: TypeKind = self.kindOf(s);
    if (isErrorKind(tKind) || isErrorKind(sKind)) return true;
    if (isPointerKind(tKind) && isPointerKind(sKind)) {
      return self.isAssignableTo(self.basesPtr[t as i32] as TypeId, self.basesPtr[s as i32] as TypeId);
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

export struct TransformMixin {
  kind: TransformMixinKind;
  noiseCounter: i32;
  opMask: u32;

  fn create(kind: TransformMixinKind): ptr<TransformMixin> {
    let m: ptr<TransformMixin> = stdAlloc(sizeof(TransformMixin) as i32) as ptr<TransformMixin>;
    m.kind = kind;
    m.noiseCounter = 0;
    m.opMask = 0xFFFFFFFF;
    return m;
  }

  fn nextNoiseSymbol(self: ptr<TransformMixin>): i32 {
    self.noiseCounter = self.noiseCounter + 1;
    return self.noiseCounter;
  }

  fn evalIntervalBinary(self: ptr<TransformMixin>, op: TransformOpKind, a: IntervalPair, b: IntervalPair): IntervalPair {
    let lo: f64 = 0.0;
    let hi: f64 = 0.0;
    match (op) {
      Add => {
        lo = a.lo + b.lo;
        hi = a.hi + b.hi;
      },
      Sub => {
        lo = a.lo - b.hi;
        hi = a.hi - b.lo;
      },
      Mul => {
        let p00: f64 = a.lo * b.lo;
        let p01: f64 = a.lo * b.hi;
        let p10: f64 = a.hi * b.lo;
        let p11: f64 = a.hi * b.hi;
        lo = fmin(fmin(p00, p01), fmin(p10, p11));
        hi = fmax(fmax(p00, p01), fmax(p10, p11));
      },
      Div => {
        if (b.lo <= 0.0 && b.hi >= 0.0) {
          lo = -1.0e308;
          hi = 1.0e308;
        } else {
          let q00: f64 = a.lo / b.lo;
          let q01: f64 = a.lo / b.hi;
          let q10: f64 = a.hi / b.lo;
          let q11: f64 = a.hi / b.hi;
          lo = fmin(fmin(q00, q01), fmin(q10, q11));
          hi = fmax(fmax(q00, q01), fmax(q10, q11));
        }
      },
      _ => {
        lo = a.lo;
        hi = a.hi;
      }
    }
    return IntervalPair { lo: lo, hi: hi };
  }

  fn evalIntervalUnary(self: ptr<TransformMixin>, op: TransformOpKind, a: IntervalPair): IntervalPair {
    let lo: f64 = a.lo;
    let hi: f64 = a.hi;
    match (op) {
      Neg => {
        lo = -a.hi;
        hi = -a.lo;
      },
      Sin => {
        lo = -1.0;
        hi = 1.0;
      },
      Cos => {
        lo = -1.0;
        hi = 1.0;
      },
      Exp => {
        lo = expF64(a.lo);
        hi = expF64(a.hi);
      },
      Relu => {
        lo = a.lo > 0.0 ? a.lo : 0.0;
        hi = a.hi > 0.0 ? a.hi : 0.0;
      },
      Sigmoid => {
        lo = sigmoidF64(a.lo);
        hi = sigmoidF64(a.hi);
      },
      Tanh => {
        lo = tanhF64(a.lo);
        hi = tanhF64(a.hi);
      },
      Sqrt => {
        lo = a.lo > 0.0 ? sqrtF64(a.lo) : 0.0;
        hi = a.hi > 0.0 ? sqrtF64(a.hi) : 0.0;
      },
      _ => {}
    }
    return IntervalPair { lo: lo, hi: hi };
  }

  fn evalMcCormickMul(
    self: ptr<TransformMixin>,
    x: f64,
    y: f64,
    xLo: f64,
    xHi: f64,
    yLo: f64,
    yHi: f64
  ): McCormickBounds {
    let cv1: f64 = xLo * y + x * yLo - xLo * yLo;
    let cv2: f64 = xHi * y + x * yHi - xHi * yHi;
    let cc1: f64 = xHi * y + x * yLo - xHi * yLo;
    let cc2: f64 = x * yHi + xLo * y - xLo * yHi;
    return McCormickBounds {
      xLo: xLo,
      xHi: xHi,
      yLo: yLo,
      yHi: yHi,
      convexLo: fmax(cv1, cv2),
      concaveHi: fmin(cc1, cc2),
    };
  }

  fn evalTangentBinary(self: ptr<TransformMixin>, op: TransformOpKind, a: DualPair, b: DualPair): DualPair {
    let v: f64 = 0.0;
    let dv: f64 = 0.0;
    match (op) {
      Add => {
        v = a.val + b.val;
        dv = a.deriv + b.deriv;
      },
      Sub => {
        v = a.val - b.val;
        dv = a.deriv - b.deriv;
      },
      Mul => {
        v = a.val * b.val;
        dv = a.val * b.deriv + b.val * a.deriv;
      },
      Div => {
        v = a.val / b.val;
        dv = (a.deriv * b.val - a.val * b.deriv) / (b.val * b.val);
      },
      _ => {
        v = a.val;
        dv = a.deriv;
      }
    }
    return DualPair { val: v, deriv: dv };
  }

  fn evalTangentUnary(self: ptr<TransformMixin>, op: TransformOpKind, a: DualPair): DualPair {
    let v: f64 = a.val;
    let dv: f64 = a.deriv;
    match (op) {
      Neg => {
        v = -a.val;
        dv = -a.deriv;
      },
      Sin => {
        v = sinF64(a.val);
        dv = cosF64(a.val) * a.deriv;
      },
      Cos => {
        v = cosF64(a.val);
        dv = -sinF64(a.val) * a.deriv;
      },
      Exp => {
        let e: f64 = expF64(a.val);
        v = e;
        dv = e * a.deriv;
      },
      Sqrt => {
        let s: f64 = sqrtF64(a.val);
        v = s;
        dv = a.deriv / (2.0 * s);
      },
      Relu => {
        v = a.val > 0.0 ? a.val : 0.0;
        dv = a.val > 0.0 ? a.deriv : 0.0;
      },
      Sigmoid => {
        let sig: f64 = sigmoidF64(a.val);
        v = sig;
        dv = sig * (1.0 - sig) * a.deriv;
      },
      Tanh => {
        let th: f64 = tanhF64(a.val);
        v = th;
        dv = (1.0 - th * th) * a.deriv;
      },
      _ => {}
    }
    return DualPair { val: v, deriv: dv };
  }

  fn evalAdjointMul(self: ptr<TransformMixin>, a: f64, b: f64, adjoint: f64): DualPair {
    return DualPair { val: adjoint * b, deriv: adjoint * a };
  }

  fn evalSparsityOr(self: ptr<TransformMixin>, a: i32, b: i32): i32 {
    return (a != 0 || b != 0) ? 1 : 0;
  }
}

export struct WritebackEdit {
  startOffset: i32;
  endOffset: i32;
  newTextPtr: usize;
  newTextLen: i32;
}

export struct WritebackSpec {
  mode: WritebackMode;
  valueFieldPtr: usize;
  valueFieldLen: i32;
  operatorPtr: usize;
  operatorLen: i32;
  templatePtr: usize;
  templateLen: i32;
  editsPtr: ptr<WritebackEdit>;
  editCount: i32;
  editCap: i32;
  scratch: ptr<ScratchPool>;

  fn create(mode: WritebackMode, valueFieldPtr: usize, valueFieldLen: i32): ptr<WritebackSpec> {
    let cap: i32 = 16;
    let wb: ptr<WritebackSpec> = stdAlloc(sizeof(WritebackSpec) as i32) as ptr<WritebackSpec>;
    wb.mode = mode;
    wb.valueFieldPtr = valueFieldPtr;
    wb.valueFieldLen = valueFieldLen;
    wb.operatorPtr = 0;
    wb.operatorLen = 0;
    wb.templatePtr = 0;
    wb.templateLen = 0;
    wb.editsPtr = stdAlloc(cap * (sizeof(WritebackEdit) as i32)) as ptr<WritebackEdit>;
    wb.editCount = 0;
    wb.editCap = cap;
    wb.scratch = scratchPoolNew(2048);
    return wb;
  }

  fn setTemplate(self: ptr<WritebackSpec>, tplPtr: usize, tplLen: i32): void {
    self.templatePtr = tplPtr;
    self.templateLen = tplLen;
  }

  fn addEdit(self: ptr<WritebackSpec>, startOffset: i32, endOffset: i32, newTextPtr: usize, newTextLen: i32): bool {
    if ((self as usize) == 0) return false;
    if (self.editCount >= self.editCap) {
      let nc: i32 = self.editCap * 2;
      let ne: ptr<WritebackEdit> = stdAlloc(nc * (sizeof(WritebackEdit) as i32)) as ptr<WritebackEdit>;
      for (let i: i32 = 0; i < self.editCount; i += 1) ne[i] = self.editsPtr[i];
      self.editsPtr = ne;
      self.editCap = nc;
    }
    let idx: i32 = self.editCount;
    self.editsPtr[idx] = WritebackEdit {
      startOffset: startOffset,
      endOffset: endOffset,
      newTextPtr: newTextPtr,
      newTextLen: newTextLen > 0 ? newTextLen : 0,
    };
    self.editCount = idx + 1;
    return true;
  }

  fn clearEdits(self: ptr<WritebackSpec>): void {
    if ((self as usize) != 0) self.editCount = 0;
  }

  fn applyEdits(self: ptr<WritebackSpec>, srcPtr: usize, srcLen: i32, outBuf: usize): i32 {
    if ((self as usize) == 0 || outBuf == 0) return 0;
    let n: i32 = self.editCount;
    if (n == 0) {
      if (srcPtr != 0 && srcLen > 0) stdBufSlice(outBuf, srcPtr, srcLen);
      return stdBufLen(outBuf);
    }

    with (scratchScope(self.scratch)) {
      // Sort ascending by startOffset (then endOffset) for single-pass linear splice
      let order: ptr<i32> = self.scratch.allocI32(n);
      for (let i: i32 = 0; i < n; i += 1) order[i] = i;
      for (let i: i32 = 1; i < n; i += 1) {
        let key: i32 = order[i];
        let keyEd: WritebackEdit = self.editsPtr[key];
        let j: i32 = i - 1;
        while (j >= 0) {
          let cur: WritebackEdit = self.editsPtr[order[j]];
          if (cur.startOffset <= keyEd.startOffset) break;
          order[j + 1] = order[j];
          j -= 1;
        }
        order[j + 1] = key;
      }

      let cursor: i32 = 0;
      for (let i: i32 = 0; i < n; i += 1) {
        let ed: WritebackEdit = self.editsPtr[order[i]];
        let st: i32 = ed.startOffset < 0 ? 0 : (ed.startOffset > srcLen ? srcLen : ed.startOffset);
        let en: i32 = ed.endOffset < st ? st : (ed.endOffset > srcLen ? srcLen : ed.endOffset);
        if (st < cursor) continue;
        if (st > cursor && srcPtr != 0) {
          stdBufSlice(outBuf, srcPtr + (cursor as usize), st - cursor);
        }
        if (ed.newTextLen > 0 && ed.newTextPtr != 0) {
          stdBufSlice(outBuf, ed.newTextPtr, ed.newTextLen);
        }
        cursor = en;
      }
      if (cursor < srcLen && srcPtr != 0) {
        stdBufSlice(outBuf, srcPtr + (cursor as usize), srcLen - cursor);
      }
    }
    return stdBufLen(outBuf);
  }
}

export struct TabularColumnSpec {
  id: ColId;
  namePtr: usize;
  nameLen: i32;
  headerPtr: usize;
  headerLen: i32;
  colType: TabularColumnType;
  editable: bool;
  hidden: bool;
  sortable: bool;
  filterable: bool;
  writebackMode: WritebackMode;
}

export struct TabularCell {
  rowId: RowId;
  colId: ColId;
  valPtr: usize;
  valLen: i32;
  startOffset: i32;
  endOffset: i32;
  valid: bool;
}

@no_gc
function isNumericSlice(p: usize, len: i32): bool {
  if (p == 0 || len <= 0) return true; // empty string allowed unless required
  let bytes: ptr<u8> = p as ptr<u8>;
  let i: i32 = 0;
  while (i < len && ((bytes[i] as i32) == 32 || (bytes[i] as i32) == 9)) i += 1;
  if (i >= len) return true;
  if ((bytes[i] as i32) == 45 || (bytes[i] as i32) == 43) i += 1;
  let seenDigit: bool = false;
  let seenDot: bool = false;
  while (i < len) {
    let c: i32 = bytes[i] as i32;
    if (c >= 48 && c <= 57) {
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

export struct TabularSchema {
  sheetIdPtr: usize;
  sheetIdLen: i32;
  sheetKind: TabularSheetKind;
  colsPtr: ptr<TabularColumnSpec>;
  colCount: i32;
  colCap: i32;
  cellsPtr: ptr<TabularCell>;
  cellCount: i32;
  cellCap: i32;
  rowCount: i32;

  fn create(sheetIdPtr: usize, sheetIdLen: i32, kind: TabularSheetKind): ptr<TabularSchema> {
    let cCap: i32 = 16;
    let cellCap: i32 = 64;
    let ts: ptr<TabularSchema> = stdAlloc(sizeof(TabularSchema) as i32) as ptr<TabularSchema>;
    ts.sheetIdPtr = sheetIdPtr;
    ts.sheetIdLen = sheetIdLen;
    ts.sheetKind = kind;
    ts.colsPtr = stdAlloc(cCap * (sizeof(TabularColumnSpec) as i32)) as ptr<TabularColumnSpec>;
    ts.colCount = 0;
    ts.colCap = cCap;
    ts.cellsPtr = stdAlloc(cellCap * (sizeof(TabularCell) as i32)) as ptr<TabularCell>;
    ts.cellCount = 0;
    ts.cellCap = cellCap;
    ts.rowCount = 0;
    return ts;
  }

  fn addColumn(
    self: ptr<TabularSchema>,
    namePtr: usize,
    nameLen: i32,
    headerPtr: usize,
    headerLen: i32,
    colType: TabularColumnType,
    editable: bool,
    writebackMode: WritebackMode
  ): ColId {
    if ((self as usize) == 0) return -1 as ColId;
    if (self.colCount >= self.colCap) {
      let nc: i32 = self.colCap * 2;
      let nCols: ptr<TabularColumnSpec> = stdAlloc(nc * (sizeof(TabularColumnSpec) as i32)) as ptr<TabularColumnSpec>;
      for (let i: i32 = 0; i < self.colCount; i += 1) nCols[i] = self.colsPtr[i];
      self.colsPtr = nCols;
      self.colCap = nc;
    }
    let cid: i32 = self.colCount;
    self.colsPtr[cid] = TabularColumnSpec {
      id: cid as ColId,
      namePtr: namePtr,
      nameLen: nameLen,
      headerPtr: headerPtr,
      headerLen: headerLen,
      colType: colType,
      editable: editable,
      hidden: false,
      sortable: true,
      filterable: true,
      writebackMode: writebackMode,
    };
    self.colCount = cid + 1;
    return cid as ColId;
  }

  fn addRow(self: ptr<TabularSchema>): RowId {
    if ((self as usize) == 0) return -1 as RowId;
    let rid: i32 = self.rowCount;
    self.rowCount = rid + 1;
    return rid as RowId;
  }

  fn findCellIndex(self: ptr<TabularSchema>, rowId: RowId, colId: ColId): i32 {
    for (let i: i32 = 0; i < self.cellCount; i += 1) {
      let c: TabularCell = self.cellsPtr[i];
      if ((c.rowId as i32) == (rowId as i32) && (c.colId as i32) == (colId as i32)) return i;
    }
    return -1;
  }

  fn setCell(
    self: ptr<TabularSchema>,
    rowId: RowId,
    colId: ColId,
    valPtr: usize,
    valLen: i32,
    startOffset: i32,
    endOffset: i32
  ): bool {
    if ((self as usize) == 0) return false;
    let idx: i32 = self.findCellIndex(rowId, colId);
    if (idx < 0) {
      if (self.cellCount >= self.cellCap) {
        let nc: i32 = self.cellCap * 2;
        let nCells: ptr<TabularCell> = stdAlloc(nc * (sizeof(TabularCell) as i32)) as ptr<TabularCell>;
        for (let i: i32 = 0; i < self.cellCount; i += 1) nCells[i] = self.cellsPtr[i];
        self.cellsPtr = nCells;
        self.cellCap = nc;
      }
      idx = self.cellCount;
      self.cellCount = idx + 1;
    }
    self.cellsPtr[idx] = TabularCell {
      rowId: rowId,
      colId: colId,
      valPtr: valPtr,
      valLen: valLen,
      startOffset: startOffset,
      endOffset: endOffset,
      valid: true,
    };
    let ok: bool = self.validateCell(rowId, colId);
    self.cellsPtr[idx].valid = ok;
    return ok;
  }

  fn validateCell(self: ptr<TabularSchema>, rowId: RowId, colId: ColId): bool {
    let cIdx: i32 = self.findCellIndex(rowId, colId);
    if (cIdx < 0) return true;
    let colIdx: i32 = colId as i32;
    if (colIdx < 0 || colIdx >= self.colCount) return false;
    let cell: TabularCell = self.cellsPtr[cIdx];
    let col: TabularColumnSpec = self.colsPtr[colIdx];
    let valid: bool = true;
    match (col.colType) {
      Number => { valid = isNumericSlice(cell.valPtr, cell.valLen); },
      _ => { valid = true; }
    }
    self.cellsPtr[cIdx].valid = valid;
    return valid;
  }

  fn updateCellWriteback(
    self: ptr<TabularSchema>,
    rowId: RowId,
    colId: ColId,
    newValPtr: usize,
    newValLen: i32,
    wb: ptr<WritebackSpec>
  ): bool {
    let colIdx: i32 = colId as i32;
    if ((self as usize) == 0 || (wb as usize) == 0 || colIdx < 0 || colIdx >= self.colCount) return false;
    if (!self.colsPtr[colIdx].editable) return false;
    let cIdx: i32 = self.findCellIndex(rowId, colId);
    if (cIdx < 0) return false;
    let oldCell: TabularCell = self.cellsPtr[cIdx];
    if (oldCell.startOffset < 0 || oldCell.endOffset < oldCell.startOffset) return false;

    if (!wb.addEdit(oldCell.startOffset, oldCell.endOffset, newValPtr, newValLen)) return false;
    self.cellsPtr[cIdx].valPtr = newValPtr;
    self.cellsPtr[cIdx].valLen = newValLen;
    return self.validateCell(rowId, colId);
  }

  fn exportCsv(self: ptr<TabularSchema>, outBuf: usize): i32 {
    if ((self as usize) == 0 || outBuf == 0) return 0;
    let firstCol: bool = true;
    for (let ci: i32 = 0; ci < self.colCount; ci += 1) {
      if (self.colsPtr[ci].hidden) continue;
      if (!firstCol) stdBufByte(outBuf, 44);
      firstCol = false;
      stdBufSlice(outBuf, self.colsPtr[ci].headerPtr, self.colsPtr[ci].headerLen);
    }
    stdBufByte(outBuf, 10);

    for (let ri: i32 = 0; ri < self.rowCount; ri += 1) {
      let firstCell: bool = true;
      for (let ci: i32 = 0; ci < self.colCount; ci += 1) {
        if (self.colsPtr[ci].hidden) continue;
        if (!firstCell) stdBufByte(outBuf, 44);
        firstCell = false;
        let idx: i32 = self.findCellIndex(ri as RowId, ci as ColId);
        if (idx >= 0) {
          let cell: TabularCell = self.cellsPtr[idx];
          let needsQuote: bool = false;
          let bp: ptr<u8> = cell.valPtr as ptr<u8>;
          for (let k: i32 = 0; k < cell.valLen; k += 1) {
            let ch: i32 = bp[k] as i32;
            if (ch == 44 || ch == 34 || ch == 10 || ch == 13) {
              needsQuote = true;
              break;
            }
          }
          if (needsQuote) {
            stdBufByte(outBuf, 34);
            for (let k: i32 = 0; k < cell.valLen; k += 1) {
              let ch: i32 = bp[k] as i32;
              if (ch == 34) stdBufByte(outBuf, 34);
              stdBufByte(outBuf, ch);
            }
            stdBufByte(outBuf, 34);
          } else {
            stdBufSlice(outBuf, cell.valPtr, cell.valLen);
          }
        }
      }
      stdBufByte(outBuf, 10);
    }
    return stdBufLen(outBuf);
  }

  fn exportTsv(self: ptr<TabularSchema>, outBuf: usize): i32 {
    if ((self as usize) == 0 || outBuf == 0) return 0;
    let firstCol: bool = true;
    for (let ci: i32 = 0; ci < self.colCount; ci += 1) {
      if (self.colsPtr[ci].hidden) continue;
      if (!firstCol) stdBufByte(outBuf, 9);
      firstCol = false;
      stdBufSlice(outBuf, self.colsPtr[ci].headerPtr, self.colsPtr[ci].headerLen);
    }
    stdBufByte(outBuf, 10);

    for (let ri: i32 = 0; ri < self.rowCount; ri += 1) {
      let firstCell: bool = true;
      for (let ci: i32 = 0; ci < self.colCount; ci += 1) {
        if (self.colsPtr[ci].hidden) continue;
        if (!firstCell) stdBufByte(outBuf, 9);
        firstCell = false;
        let idx: i32 = self.findCellIndex(ri as RowId, ci as ColId);
        if (idx >= 0) {
          let cell: TabularCell = self.cellsPtr[idx];
          let bp: ptr<u8> = cell.valPtr as ptr<u8>;
          for (let k: i32 = 0; k < cell.valLen; k += 1) {
            let ch: i32 = bp[k] as i32;
            if (ch == 9 || ch == 10 || ch == 13) stdBufByte(outBuf, 32);
            else stdBufByte(outBuf, ch);
          }
        }
      }
      stdBufByte(outBuf, 10);
    }
    return stdBufLen(outBuf);
  }
}
