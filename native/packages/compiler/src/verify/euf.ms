// SPDX-License-Identifier: AGPL-3.0-or-later
// EUF (Equality with Uninterpreted Functions) Congruence Closure + McCarthy Theory of Arrays
// (`select`/`store` axioms) for `/native` static contract verification.
// Stage-0 compatible: flat SoA union-find, zero external deps.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind } from "../ir/ast";
import { TK_EQEQ, TK_NEQ } from "../parse/tokens";

export const EUF_MAX_TERMS: i32 = 128;

const TERM_IDENT: i32 = 1;
const TERM_INT: i32 = 2;
const TERM_MEMBER: i32 = 3;
const TERM_INDEX: i32 = 4;
const TERM_CALL: i32 = 5;

export class EufStoreEntry {
  arrName: String;
  idxTerm: i32;
  valTerm: i32;
  next: EufStoreEntry?;

  constructor(arrName: String, idxTerm: i32, valTerm: i32, next: EufStoreEntry?) {
    this.arrName = arrName;
    this.idxTerm = idxTerm;
    this.valTerm = valTerm;
    this.next = next;
  }
}

export class EufDiseq {
  a: i32;
  b: i32;
  next: EufDiseq?;

  constructor(a: i32, b: i32, next: EufDiseq?) {
    this.a = a;
    this.b = b;
    this.next = next;
  }
}

export class EufContext {
  count: i32;
  kind: i32*;
  namePtr: usize*;
  nameLen: i32*;
  intVal: i32*;
  arg0: i32*;
  arg1: i32*;
  parent: i32*;
  stores: EufStoreEntry?;
  diseqs: EufDiseq?;

  constructor() {
    this.count = 0;
    this.kind = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.namePtr = alloc((EUF_MAX_TERMS * 8) as usize) as usize*;
    this.nameLen = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.intVal = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.arg0 = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.arg1 = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.parent = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.stores = null;
    this.diseqs = null;
  }

  copyFrom(src: EufContext): void {
    this.count = src.count;
    let i: i32 = 0;
    while (i < src.count) {
      this.kind[i] = src.kind[i];
      this.namePtr[i] = src.namePtr[i];
      this.nameLen[i] = src.nameLen[i];
      this.intVal[i] = src.intVal[i];
      this.arg0[i] = src.arg0[i];
      this.arg1[i] = src.arg1[i];
      this.parent[i] = src.parent[i];
      i += 1;
    }
    this.stores = src.stores;
    this.diseqs = src.diseqs;
  }

  clone(): EufContext {
    let c = new EufContext();
    c.copyFrom(this);
    return c;
  }

  find(x: i32): i32 {
    if (x < 0 || x >= this.count) return -1;
    let r = x;
    while (this.parent[r] != r) {
      r = this.parent[r];
    }
    let cur = x;
    while (this.parent[cur] != r) {
      let nxt = this.parent[cur];
      this.parent[cur] = r;
      cur = nxt;
    }
    return r;
  }

  sameName(i: i32, ptr: usize, len: i32): bool {
    if (this.nameLen[i] != len) return false;
    if (len == 0) return true;
    return bytesSliceEqual(this.namePtr[i], len as usize, ptr, len as usize);
  }

  internRaw(k: i32, ptr: usize, len: i32, iv: i32, a0: i32, a1: i32): i32 {
    let i: i32 = 0;
    while (i < this.count) {
      if (this.kind[i] == k && this.intVal[i] == iv && this.arg0[i] == a0 && this.arg1[i] == a1 && this.sameName(i, ptr, len)) {
        return i;
      }
      i += 1;
    }
    if (this.count >= EUF_MAX_TERMS) return -1;
    let id = this.count;
    this.count = id + 1;
    this.kind[id] = k;
    this.namePtr[id] = ptr;
    this.nameLen[id] = len;
    this.intVal[id] = iv;
    this.arg0[id] = a0;
    this.arg1[id] = a1;
    this.parent[id] = id;
    return id;
  }

  internExpr(e: AstNode?, depth: i32): i32 {
    if (e == null || depth > 16) return -1;
    let k = e.kind;
    if (k == NodeKind.Ident) {
      let nm = e.nameView();
      return this.internRaw(TERM_IDENT, nm.data as usize, nm.len as i32, 0, -1, -1);
    }
    if (k == NodeKind.Int) {
      return this.internRaw(TERM_INT, 0, 0, e.intVal, -1, -1);
    }
    if (k == NodeKind.Member) {
      let base = this.internExpr(e.left, depth + 1);
      if (base < 0) return -1;
      let fnm = e.nameView();
      return this.internRaw(TERM_MEMBER, fnm.data as usize, fnm.len as i32, 0, base, -1);
    }
    if (k == NodeKind.Index) {
      let arr = this.internExpr(e.left, depth + 1);
      let idx = this.internExpr(e.right, depth + 1);
      if (arr < 0 || idx < 0) return -1;
      // McCarthy read-over-write axiom: if `e.left` is a named array with a matching store, resolve it!
      if (e.left != null && e.left.kind == NodeKind.Ident) {
        let arrNm = e.left.nameView();
        let st = this.stores;
        while (st != null) {
          if (st.arrName.equals(arrNm)) {
            if (this.areEqual(st.idxTerm, idx)) {
              return st.valTerm;
            }
            if (!this.areDisequal(st.idxTerm, idx)) {
              // Unknown aliasing between indices: stop walking older stores conservatively.
              break;
            }
          }
          st = st.next;
        }
      }
      return this.internRaw(TERM_INDEX, 0, 0, 0, arr, idx);
    }
    if (k == NodeKind.Call && e.left != null && e.left.kind == NodeKind.Ident) {
      let fnm = e.left.nameView();
      let a0 = -1;
      let a1 = -1;
      let ch = e.firstChild;
      if (ch != null) {
        a0 = this.internExpr(ch, depth + 1);
        if (a0 < 0) return -1;
        let ch2 = ch.next;
        if (ch2 != null) {
          if (ch2.next != null) return -1;
          a1 = this.internExpr(ch2, depth + 1);
          if (a1 < 0) return -1;
        }
      }
      return this.internRaw(TERM_CALL, fnm.data as usize, fnm.len as i32, 0, a0, a1);
    }
    return -1;
  }

  merge(a: i32, b: i32): void {
    let ra = this.find(a);
    let rb = this.find(b);
    if (ra < 0 || rb < 0 || ra == rb) return;
    this.parent[rb] = ra;
    this.propagateCongruence();
  }

  propagateCongruence(): void {
    let changed = true;
    let iters: i32 = 0;
    while (changed && iters < 32) {
      changed = false;
      iters += 1;
      let i: i32 = 0;
      while (i < this.count) {
        let ki = this.kind[i];
        if (ki == TERM_MEMBER || ki == TERM_INDEX || ki == TERM_CALL) {
          let ri = this.find(i);
          let j: i32 = i + 1;
          while (j < this.count) {
            if (this.kind[j] == ki && this.find(j) != ri && this.sameName(j, this.namePtr[i], this.nameLen[i])) {
              let a0Match = (this.arg0[i] < 0 && this.arg0[j] < 0) ||
                (this.arg0[i] >= 0 && this.arg0[j] >= 0 && this.find(this.arg0[i]) == this.find(this.arg0[j]));
              let a1Match = (this.arg1[i] < 0 && this.arg1[j] < 0) ||
                (this.arg1[i] >= 0 && this.arg1[j] >= 0 && this.find(this.arg1[i]) == this.find(this.arg1[j]));
              if (a0Match && a1Match) {
                this.parent[this.find(j)] = ri;
                changed = true;
              }
            }
            j += 1;
          }
        }
        i += 1;
      }
    }
  }

  areEqual(a: i32, b: i32): bool {
    if (a < 0 || b < 0) return false;
    return this.find(a) == this.find(b);
  }

  areDisequal(a: i32, b: i32): bool {
    if (a < 0 || b < 0) return false;
    let ra = this.find(a);
    let rb = this.find(b);
    if (ra == rb) return false;
    // Distinct integer constants are always disequal
    let i: i32 = 0;
    let hasIntA = false;
    let intA: i32 = 0;
    let hasIntB = false;
    let intB: i32 = 0;
    while (i < this.count) {
      if (this.kind[i] == TERM_INT) {
        let r = this.find(i);
        if (r == ra) { hasIntA = true; intA = this.intVal[i]; }
        if (r == rb) { hasIntB = true; intB = this.intVal[i]; }
      }
      i += 1;
    }
    if (hasIntA && hasIntB && intA != intB) return true;
    let d = this.diseqs;
    while (d != null) {
      let r1 = this.find(d.a);
      let r2 = this.find(d.b);
      if ((r1 == ra && r2 == rb) || (r1 == rb && r2 == ra)) return true;
      d = d.next;
    }
    return false;
  }

  assertEqExpr(lhs: AstNode?, rhs: AstNode?): void {
    let a = this.internExpr(lhs, 0);
    let b = this.internExpr(rhs, 0);
    if (a >= 0 && b >= 0) this.merge(a, b);
  }

  assertNeqExpr(lhs: AstNode?, rhs: AstNode?): void {
    let a = this.internExpr(lhs, 0);
    let b = this.internExpr(rhs, 0);
    if (a >= 0 && b >= 0) {
      this.diseqs = new EufDiseq(a, b, this.diseqs);
    }
  }

  reset(): void {
    this.count = 0;
    this.stores = null;
    this.diseqs = null;
  }

  forgetVar(name: String): void {
    if (this.count == 0 && this.stores == null && this.diseqs == null) return;
    let np = name.data as usize;
    let nl = name.len as i32;
    let i: i32 = 0;
    while (i < this.count) {
      if (this.kind[i] == TERM_IDENT && this.sameName(i, np, nl)) {
        this.reset();
        return;
      }
      i += 1;
    }
    let st = this.stores;
    while (st != null) {
      if (st.arrName.equals(name)) {
        this.reset();
        return;
      }
      st = st.next;
    }
  }

  recordArrayStore(arrName: String, idxExpr: AstNode?, valExpr: AstNode?): void {
    let idx = this.internExpr(idxExpr, 0);
    let val = this.internExpr(valExpr, 0);
    if (idx >= 0 && val >= 0) {
      this.stores = new EufStoreEntry(arrName, idx, val, this.stores);
    }
  }

  evalCmpExpr(op: i32, lhs: AstNode?, rhs: AstNode?): i32 {
    if (op != TK_EQEQ && op != TK_NEQ) return 0;
    let a = this.internExpr(lhs, 0);
    let b = this.internExpr(rhs, 0);
    if (a < 0 || b < 0) return 0;
    this.propagateCongruence();
    if (op == TK_EQEQ) {
      if (this.areEqual(a, b)) return 1;
      if (this.areDisequal(a, b)) return -1;
      return 0;
    }
    if (this.areDisequal(a, b)) return 1;
    if (this.areEqual(a, b)) return -1;
    return 0;
  }
}
