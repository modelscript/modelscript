// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-contained AST, flat-system IR, unit-dimension, and diagnostic records for Modelica.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";

export enum MoClassKind {
  Model = 0,
  Connector = 1,
  Record = 2,
  Block = 3,
  Package = 4,
  Type = 5,
  Function = 6,
}

export enum MoVariability {
  Continuous = 0,
  Parameter = 1,
  Constant = 2,
  Discrete = 3,
}

export enum MoCausality {
  Local = 0,
  Input = 1,
  Output = 2,
}

export enum MoExprKind {
  RealLit = 0,
  IntLit = 1,
  BoolLit = 2,
  Ident = 3,
  Member = 4,
  Der = 5,
  Neg = 6,
  Add = 7,
  Sub = 8,
  Mul = 9,
  Div = 10,
  Pow = 11,
  Call = 12,
}

export enum MoDiagSeverity {
  Info = 0,
  Warning = 1,
  Error = 2,
}

export const MO_CODE_PARSE_ERROR: i32 = 1001;
export const MO_CODE_CLASS_NOT_FOUND: i32 = 2003;
export const MO_CODE_VAR_NOT_FOUND: i32 = 2002;
export const MO_CODE_UNIT_MISMATCH: i32 = 3010;
export const MO_CODE_CONNECT_MISMATCH: i32 = 3003;
export const MO_CODE_UNBALANCED: i32 = 5002;

// 7-D SI base dimension vector: [kg, m, s, A, K, mol, cd]
export class MoUnitDim {
  kg: i32;
  m: i32;
  s: i32;
  amp: i32;
  k: i32;
  mol: i32;
  cd: i32;
  valid: bool;

  constructor(kg: i32, m: i32, s: i32, amp: i32, k: i32, mol: i32, cd: i32, valid: bool) {
    this.kg = kg;
    this.m = m;
    this.s = s;
    this.amp = amp;
    this.k = k;
    this.mol = mol;
    this.cd = cd;
    this.valid = valid;
  }

  static dimensionless(): MoUnitDim {
    return new MoUnitDim(0, 0, 0, 0, 0, 0, 0, true);
  }

  static unknown(): MoUnitDim {
    return new MoUnitDim(0, 0, 0, 0, 0, 0, 0, false);
  }

  equals(other: MoUnitDim): bool {
    if (!this.valid || !other.valid) return true;
    return this.kg == other.kg &&
      this.m == other.m &&
      this.s == other.s &&
      this.amp == other.amp &&
      this.k == other.k &&
      this.mol == other.mol &&
      this.cd == other.cd;
  }

  mul(other: MoUnitDim): MoUnitDim {
    if (!this.valid || !other.valid) return MoUnitDim.unknown();
    return new MoUnitDim(
      this.kg + other.kg,
      this.m + other.m,
      this.s + other.s,
      this.amp + other.amp,
      this.k + other.k,
      this.mol + other.mol,
      this.cd + other.cd,
      true
    );
  }

  div(other: MoUnitDim): MoUnitDim {
    if (!this.valid || !other.valid) return MoUnitDim.unknown();
    return new MoUnitDim(
      this.kg - other.kg,
      this.m - other.m,
      this.s - other.s,
      this.amp - other.amp,
      this.k - other.k,
      this.mol - other.mol,
      this.cd - other.cd,
      true
    );
  }

  powInt(e: i32): MoUnitDim {
    if (!this.valid) return MoUnitDim.unknown();
    return new MoUnitDim(
      this.kg * e,
      this.m * e,
      this.s * e,
      this.amp * e,
      this.k * e,
      this.mol * e,
      this.cd * e,
      true
    );
  }
}

export class MoStringPool {
  count: i32;
  cap: i32;
  offsets: i32*;
  lens: i32*;
  bytes: u8*;
  byteLen: i32;
  byteCap: i32;

  constructor() {
    this.count = 0;
    this.cap = 128;
    this.byteLen = 0;
    this.byteCap = 4096;
    unsafe {
      this.offsets = alloc((this.cap as usize) * 4) as i32*;
      this.lens = alloc((this.cap as usize) * 4) as i32*;
      this.bytes = alloc(this.byteCap as usize) as u8*;
    }
  }

  intern(ptr: usize, len: i32): i32 {
    let n: i32 = len if len > 0 else 0;
    unsafe {
      for (let id: i32 = 0; id < this.count; id += 1) {
        if (this.lens[id] == n) {
          let off: i32 = this.offsets[id];
          let src = ptr as u8*;
          let same: bool = true;
          for (let i: i32 = 0; i < n; i += 1) {
            if (this.bytes[off + i] != src[i]) {
              same = false;
              break;
            }
          }
          if (same) return id;
        }
      }
      if (this.count >= this.cap) {
        let nc: i32 = this.cap * 2;
        let no = alloc((nc as usize) * 4) as i32*;
        let nl = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.count; i += 1) {
          no[i] = this.offsets[i];
          nl[i] = this.lens[i];
        }
        this.offsets = no;
        this.lens = nl;
        this.cap = nc;
      }
      if (this.byteLen + n + 1 > this.byteCap) {
        let nbc: i32 = this.byteCap * 2;
        while (nbc < this.byteLen + n + 1) nbc = nbc * 2;
        let nb = alloc(nbc as usize) as u8*;
        for (let i: i32 = 0; i < this.byteLen; i += 1) nb[i] = this.bytes[i];
        this.bytes = nb;
        this.byteCap = nbc;
      }
      let off: i32 = this.byteLen;
      if (ptr != 0 && n > 0) {
        let src = ptr as u8*;
        for (let i: i32 = 0; i < n; i += 1) this.bytes[off + i] = src[i];
      }
      this.bytes[off + n] = 0u8;
      this.byteLen = off + n + 1;
      let id: i32 = this.count;
      this.offsets[id] = off;
      this.lens[id] = n;
      this.count = id + 1;
      return id;
    }
  }

  internLit(lit: u8*): i32 {
    let n: i32 = 0;
    unsafe {
      while (lit[n] != 0u8) n += 1;
      return this.intern(lit as usize, n);
    }
  }

  getPtr(id: i32): usize {
    if (id < 0 || id >= this.count) return 0;
    unsafe {
      return (this.bytes as usize) + (this.offsets[id] as usize);
    }
  }

  getLen(id: i32): i32 {
    if (id < 0 || id >= this.count) return 0;
    unsafe {
      return this.lens[id];
    }
  }

  eqLit(id: i32, lit: u8*): bool {
    if (id < 0 || id >= this.count) return false;
    unsafe {
      let n: i32 = 0;
      while (lit[n] != 0u8) n += 1;
      if (this.lens[id] != n) return false;
      let off: i32 = this.offsets[id];
      for (let i: i32 = 0; i < n; i += 1) {
        if (this.bytes[off + i] != lit[i]) return false;
      }
      return true;
    }
  }

  concatDot(prefixId: i32, suffixId: i32): i32 {
    let pLen: i32 = this.getLen(prefixId);
    if (pLen <= 0) return suffixId;
    let sLen: i32 = this.getLen(suffixId);
    let total: i32 = pLen + 1 + sLen;
    unsafe {
      let tmp = alloc((total + 1) as usize) as u8*;
      let pp = this.getPtr(prefixId) as u8*;
      let sp = this.getPtr(suffixId) as u8*;
      for (let i: i32 = 0; i < pLen; i += 1) tmp[i] = pp[i];
      tmp[pLen] = 46u8;
      for (let i: i32 = 0; i < sLen; i += 1) tmp[pLen + 1 + i] = sp[i];
      tmp[total] = 0u8;
      return this.intern(tmp as usize, total);
    }
  }
}

export class MoExpr {
  kind: i32;
  numVal: f64;
  nameId: i32;
  left: i32;
  right: i32;
  line: i32;

  constructor(kind: i32, numVal: f64, nameId: i32, left: i32, right: i32, line: i32) {
    this.kind = kind;
    this.numVal = numVal;
    this.nameId = nameId;
    this.left = left;
    this.right = right;
    this.line = line;
  }
}

export class MoMod {
  nameId: i32;
  exprId: i32;
  strValId: i32;

  constructor(nameId: i32, exprId: i32, strValId: i32) {
    this.nameId = nameId;
    this.exprId = exprId;
    this.strValId = strValId;
  }
}

export class MoComponent {
  nameId: i32;
  typeNameId: i32;
  variability: i32;
  causality: i32;
  isFlow: bool;
  isProtected: bool;
  bindingExpr: i32;
  startExpr: i32;
  unitId: i32;
  modStart: i32;
  modCount: i32;
  line: i32;

  constructor() {
    this.nameId = -1;
    this.typeNameId = -1;
    this.variability = MoVariability.Continuous as i32;
    this.causality = MoCausality.Local as i32;
    this.isFlow = false;
    this.isProtected = false;
    this.bindingExpr = -1;
    this.startExpr = -1;
    this.unitId = -1;
    this.modStart = 0;
    this.modCount = 0;
    this.line = 1;
  }
}

export class MoEquation {
  isInitial: bool;
  isConnect: bool;
  lhsExpr: i32;
  rhsExpr: i32;
  line: i32;

  constructor(isInitial: bool, isConnect: bool, lhsExpr: i32, rhsExpr: i32, line: i32) {
    this.isInitial = isInitial;
    this.isConnect = isConnect;
    this.lhsExpr = lhsExpr;
    this.rhsExpr = rhsExpr;
    this.line = line;
  }
}

export class MoClassDef {
  nameId: i32;
  kind: i32;
  compStart: i32;
  compCount: i32;
  eqStart: i32;
  eqCount: i32;
  extendsNameId: i32;
  line: i32;

  constructor() {
    this.nameId = -1;
    this.kind = MoClassKind.Model as i32;
    this.compStart = 0;
    this.compCount = 0;
    this.eqStart = 0;
    this.eqCount = 0;
    this.extendsNameId = -1;
    this.line = 1;
  }
}

export class MoDiagnostic {
  code: i32;
  severity: i32;
  line: i32;
  msgId: i32;

  constructor(code: i32, severity: i32, line: i32, msgId: i32) {
    this.code = code;
    this.severity = severity;
    this.line = line;
    this.msgId = msgId;
  }
}

// Flat arena container for parsed Modelica model definitions.
export class MoProgram {
  pool: MoStringPool;

  classCount: i32;
  classCap: i32;
  classes: MoClassDef*;

  compCount: i32;
  compCap: i32;
  comps: MoComponent*;

  modCount: i32;
  modCap: i32;
  mods: MoMod*;

  eqCount: i32;
  eqCap: i32;
  eqs: MoEquation*;

  exprCount: i32;
  exprCap: i32;
  exprs: MoExpr*;

  diagCount: i32;
  diagCap: i32;
  diags: MoDiagnostic*;

  constructor() {
    this.pool = new MoStringPool();
    this.classCount = 0; this.classCap = 32;
    this.compCount = 0; this.compCap = 128;
    this.modCount = 0; this.modCap = 128;
    this.eqCount = 0; this.eqCap = 256;
    this.exprCount = 0; this.exprCap = 512;
    this.diagCount = 0; this.diagCap = 32;
    unsafe {
      this.classes = alloc((this.classCap as usize) * 8) as MoClassDef*;
      this.comps = alloc((this.compCap as usize) * 8) as MoComponent*;
      this.mods = alloc((this.modCap as usize) * 8) as MoMod*;
      this.eqs = alloc((this.eqCap as usize) * 8) as MoEquation*;
      this.exprs = alloc((this.exprCap as usize) * 8) as MoExpr*;
      this.diags = alloc((this.diagCap as usize) * 8) as MoDiagnostic*;
    }
  }

  addClass(cls: MoClassDef): i32 {
    unsafe {
      if (this.classCount >= this.classCap) {
        let nc: i32 = this.classCap * 2;
        let arr = alloc((nc as usize) * 8) as MoClassDef*;
        for (let i: i32 = 0; i < this.classCount; i += 1) arr[i] = this.classes[i];
        this.classes = arr;
        this.classCap = nc;
      }
      let idx: i32 = this.classCount;
      this.classes[idx] = cls;
      this.classCount = idx + 1;
      return idx;
    }
  }

  addComp(c: MoComponent): i32 {
    unsafe {
      if (this.compCount >= this.compCap) {
        let nc: i32 = this.compCap * 2;
        let arr = alloc((nc as usize) * 8) as MoComponent*;
        for (let i: i32 = 0; i < this.compCount; i += 1) arr[i] = this.comps[i];
        this.comps = arr;
        this.compCap = nc;
      }
      let idx: i32 = this.compCount;
      this.comps[idx] = c;
      this.compCount = idx + 1;
      return idx;
    }
  }

  addMod(m: MoMod): i32 {
    unsafe {
      if (this.modCount >= this.modCap) {
        let nc: i32 = this.modCap * 2;
        let arr = alloc((nc as usize) * 8) as MoMod*;
        for (let i: i32 = 0; i < this.modCount; i += 1) arr[i] = this.mods[i];
        this.mods = arr;
        this.modCap = nc;
      }
      let idx: i32 = this.modCount;
      this.mods[idx] = m;
      this.modCount = idx + 1;
      return idx;
    }
  }

  addEq(e: MoEquation): i32 {
    unsafe {
      if (this.eqCount >= this.eqCap) {
        let nc: i32 = this.eqCap * 2;
        let arr = alloc((nc as usize) * 8) as MoEquation*;
        for (let i: i32 = 0; i < this.eqCount; i += 1) arr[i] = this.eqs[i];
        this.eqs = arr;
        this.eqCap = nc;
      }
      let idx: i32 = this.eqCount;
      this.eqs[idx] = e;
      this.eqCount = idx + 1;
      return idx;
    }
  }

  addExpr(e: MoExpr): i32 {
    unsafe {
      if (this.exprCount >= this.exprCap) {
        let nc: i32 = this.exprCap * 2;
        let arr = alloc((nc as usize) * 8) as MoExpr*;
        for (let i: i32 = 0; i < this.exprCount; i += 1) arr[i] = this.exprs[i];
        this.exprs = arr;
        this.exprCap = nc;
      }
      let idx: i32 = this.exprCount;
      this.exprs[idx] = e;
      this.exprCount = idx + 1;
      return idx;
    }
  }

  addDiag(code: i32, severity: i32, line: i32, msgLit: u8*): void {
    let msgId: i32 = this.pool.internLit(msgLit);
    let d = new MoDiagnostic(code, severity, line, msgId);
    unsafe {
      if (this.diagCount >= this.diagCap) {
        let nc: i32 = this.diagCap * 2;
        let arr = alloc((nc as usize) * 8) as MoDiagnostic*;
        for (let i: i32 = 0; i < this.diagCount; i += 1) arr[i] = this.diags[i];
        this.diags = arr;
        this.diagCap = nc;
      }
      this.diags[this.diagCount] = d;
      this.diagCount += 1;
    }
  }

  findClass(nameId: i32): i32 {
    unsafe {
      for (let i: i32 = 0; i < this.classCount; i += 1) {
        if (this.classes[i].nameId == nameId) return i;
      }
    }
    return -1;
  }

  findClassLit(lit: u8*): i32 {
    unsafe {
      for (let i: i32 = 0; i < this.classCount; i += 1) {
        if (this.pool.eqLit(this.classes[i].nameId, lit)) return i;
      }
    }
    return -1;
  }
}

export class MoFlatVar {
  nameId: i32;
  typeNameId: i32;
  variability: i32;
  causality: i32;
  isFlow: bool;
  hasValue: bool;
  value: f64;
  unitId: i32;

  constructor(nameId: i32, typeNameId: i32, variability: i32, causality: i32, isFlow: bool, hasValue: bool, value: f64, unitId: i32) {
    this.nameId = nameId;
    this.typeNameId = typeNameId;
    this.variability = variability;
    this.causality = causality;
    this.isFlow = isFlow;
    this.hasValue = hasValue;
    this.value = value;
    this.unitId = unitId;
  }
}

export class MoFlatSystem {
  pool: MoStringPool;
  rootNameId: i32;

  varCount: i32;
  varCap: i32;
  vars: MoFlatVar*;

  eqCount: i32;
  eqCap: i32;
  eqs: MoEquation*;

  exprCount: i32;
  exprCap: i32;
  exprs: MoExpr*;

  diagCount: i32;
  diagCap: i32;
  diags: MoDiagnostic*;

  paramCount: i32;
  unknownCount: i32;
  scalarEqCount: i32;
  connectPotentialEqCount: i32;
  connectFlowEqCount: i32;
  unitErrorCount: i32;
  isBalanced: bool;

  constructor(pool: MoStringPool, rootNameId: i32) {
    this.pool = pool;
    this.rootNameId = rootNameId;
    this.varCount = 0; this.varCap = 128;
    this.eqCount = 0; this.eqCap = 256;
    this.exprCount = 0; this.exprCap = 512;
    this.diagCount = 0; this.diagCap = 32;
    this.paramCount = 0;
    this.unknownCount = 0;
    this.scalarEqCount = 0;
    this.connectPotentialEqCount = 0;
    this.connectFlowEqCount = 0;
    this.unitErrorCount = 0;
    this.isBalanced = false;
    unsafe {
      this.vars = alloc((this.varCap as usize) * 8) as MoFlatVar*;
      this.eqs = alloc((this.eqCap as usize) * 8) as MoEquation*;
      this.exprs = alloc((this.exprCap as usize) * 8) as MoExpr*;
      this.diags = alloc((this.diagCap as usize) * 8) as MoDiagnostic*;
    }
  }

  addVar(v: MoFlatVar): i32 {
    unsafe {
      if (this.varCount >= this.varCap) {
        let nc: i32 = this.varCap * 2;
        let arr = alloc((nc as usize) * 8) as MoFlatVar*;
        for (let i: i32 = 0; i < this.varCount; i += 1) arr[i] = this.vars[i];
        this.vars = arr;
        this.varCap = nc;
      }
      let idx: i32 = this.varCount;
      this.vars[idx] = v;
      this.varCount = idx + 1;
      return idx;
    }
  }

  addExpr(e: MoExpr): i32 {
    unsafe {
      if (this.exprCount >= this.exprCap) {
        let nc: i32 = this.exprCap * 2;
        let arr = alloc((nc as usize) * 8) as MoExpr*;
        for (let i: i32 = 0; i < this.exprCount; i += 1) arr[i] = this.exprs[i];
        this.exprs = arr;
        this.exprCap = nc;
      }
      let idx: i32 = this.exprCount;
      this.exprs[idx] = e;
      this.exprCount = idx + 1;
      return idx;
    }
  }

  addEq(e: MoEquation): i32 {
    unsafe {
      if (this.eqCount >= this.eqCap) {
        let nc: i32 = this.eqCap * 2;
        let arr = alloc((nc as usize) * 8) as MoEquation*;
        for (let i: i32 = 0; i < this.eqCount; i += 1) arr[i] = this.eqs[i];
        this.eqs = arr;
        this.eqCap = nc;
      }
      let idx: i32 = this.eqCount;
      this.eqs[idx] = e;
      this.eqCount = idx + 1;
      return idx;
    }
  }

  addDiag(code: i32, severity: i32, line: i32, msgLit: u8*): void {
    let msgId: i32 = this.pool.internLit(msgLit);
    let d = new MoDiagnostic(code, severity, line, msgId);
    unsafe {
      if (this.diagCount >= this.diagCap) {
        let nc: i32 = this.diagCap * 2;
        let arr = alloc((nc as usize) * 8) as MoDiagnostic*;
        for (let i: i32 = 0; i < this.diagCount; i += 1) arr[i] = this.diags[i];
        this.diags = arr;
        this.diagCap = nc;
      }
      this.diags[this.diagCount] = d;
      this.diagCount += 1;
    }
  }

  findVar(nameId: i32): i32 {
    unsafe {
      for (let i: i32 = 0; i < this.varCount; i += 1) {
        if (this.vars[i].nameId == nameId) return i;
      }
    }
    return -1;
  }

  findVarLit(lit: u8*): i32 {
    unsafe {
      for (let i: i32 = 0; i < this.varCount; i += 1) {
        if (this.pool.eqLit(this.vars[i].nameId, lit)) return i;
      }
    }
    return -1;
  }
}
