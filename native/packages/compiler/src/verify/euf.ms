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
export const EUF_MAX_EDGES: i32 = 256;

export const EUF_PROOF_REFL: i32 = 0;
export const EUF_PROOF_HYP: i32 = 1;
export const EUF_PROOF_SYMM: i32 = 2;
export const EUF_PROOF_TRANS: i32 = 3;
export const EUF_PROOF_CONG: i32 = 4;

const TERM_IDENT: i32 = 1;
const TERM_INT: i32 = 2;
const TERM_MEMBER: i32 = 3;
const TERM_INDEX: i32 = 4;
const TERM_CALL: i32 = 5;

export class EufProofStep {
  id: i32;
  kind: i32;
  lhs: i32;
  rhs: i32;
  prem0: i32;
  prem1: i32;
  next: EufProofStep?;

  constructor(id: i32, kind: i32, lhs: i32, rhs: i32, prem0: i32, prem1: i32, next: EufProofStep?) {
    this.id = id;
    this.kind = kind;
    this.lhs = lhs;
    this.rhs = rhs;
    this.prem0 = prem0;
    this.prem1 = prem1;
    this.next = next;
  }
}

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
  // Explicit uncompressed proof forest (undirected adjacency list of merge edges)
  edgeCount: i32;
  edgeHead: i32*;
  edgeTo: i32*;
  edgeNext: i32*;
  edgeKind: i32*;
  edgeDir: i32*; // 1 if (u -> v) is forward hypothesis/cong edge, -1 if reverse
  edgeArg0A: i32*;
  edgeArg0B: i32*;
  edgeArg1A: i32*;
  edgeArg1B: i32*;
  // Raw hypothesis pairs (a == b) recorded for independent proof checking
  hypCount: i32;
  hypA: i32*;
  hypB: i32*;
  stores: EufStoreEntry?;
  diseqs: EufDiseq?;

  constructor() {
    this.count = 0;
    this.edgeCount = 0;
    this.hypCount = 0;
    unsafe { this.kind = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.namePtr = alloc((EUF_MAX_TERMS * 8) as usize) as usize*;
    this.nameLen = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.intVal = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.arg0 = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.arg1 = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.parent = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.edgeHead = alloc((EUF_MAX_TERMS * 4) as usize) as i32*;
    this.edgeTo = alloc((EUF_MAX_EDGES * 4) as usize) as i32*;
    this.edgeNext = alloc((EUF_MAX_EDGES * 4) as usize) as i32*;
    this.edgeKind = alloc((EUF_MAX_EDGES * 4) as usize) as i32*;
    this.edgeDir = alloc((EUF_MAX_EDGES * 4) as usize) as i32*;
    this.edgeArg0A = alloc((EUF_MAX_EDGES * 4) as usize) as i32*;
    this.edgeArg0B = alloc((EUF_MAX_EDGES * 4) as usize) as i32*;
    this.edgeArg1A = alloc((EUF_MAX_EDGES * 4) as usize) as i32*;
    this.edgeArg1B = alloc((EUF_MAX_EDGES * 4) as usize) as i32*;
    this.hypA = alloc((EUF_MAX_EDGES * 4) as usize) as i32*;
    this.hypB = alloc((EUF_MAX_EDGES * 4) as usize) as i32*;
    for (let i = 0; i < EUF_MAX_TERMS; i += 1) this.edgeHead[i] = -1; }
    this.stores = null;
    this.diseqs = null;
  }

  copyFrom(src: EufContext): void {
    this.count = src.count;
    this.edgeCount = src.edgeCount;
    this.hypCount = src.hypCount;
    let i: i32 = 0;
    while (i < src.count) {
      unsafe { this.kind[i] = src.kind[i];
      this.namePtr[i] = src.namePtr[i];
      this.nameLen[i] = src.nameLen[i];
      this.intVal[i] = src.intVal[i];
      this.arg0[i] = src.arg0[i];
      this.arg1[i] = src.arg1[i];
      this.parent[i] = src.parent[i];
      this.edgeHead[i] = src.edgeHead[i]; }
      i += 1;
    }
    let e: i32 = 0;
    while (e < src.edgeCount) {
      unsafe { this.edgeTo[e] = src.edgeTo[e];
      this.edgeNext[e] = src.edgeNext[e];
      this.edgeKind[e] = src.edgeKind[e];
      this.edgeDir[e] = src.edgeDir[e];
      this.edgeArg0A[e] = src.edgeArg0A[e];
      this.edgeArg0B[e] = src.edgeArg0B[e];
      this.edgeArg1A[e] = src.edgeArg1A[e];
      this.edgeArg1B[e] = src.edgeArg1B[e]; }
      e += 1;
    }
    let h: i32 = 0;
    while (h < src.hypCount) {
      unsafe { this.hypA[h] = src.hypA[h];
      this.hypB[h] = src.hypB[h]; }
      h += 1;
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
    unsafe { while (this.parent[r] != r) {
      r = this.parent[r];
    } }
    let cur = x;
    unsafe { while (this.parent[cur] != r) {
      let nxt = this.parent[cur];
      this.parent[cur] = r;
      cur = nxt;
    } }
    return r;
  }

  sameName(i: i32, ptr: usize, len: i32): bool {
    unsafe { if (this.nameLen[i] != len) return false; }
    if (len == 0) return true;
    unsafe { return bytesSliceEqual(this.namePtr[i], len as usize, ptr, len as usize); }
  }

  internRaw(k: i32, ptr: usize, len: i32, iv: i32, a0: i32, a1: i32): i32 {
    let i: i32 = 0;
    while (i < this.count) {
      unsafe { if (this.kind[i] == k && this.intVal[i] == iv && this.arg0[i] == a0 && this.arg1[i] == a1 && this.sameName(i, ptr, len)) {
        return i;
      } }
      i += 1;
    }
    if (this.count >= EUF_MAX_TERMS) return -1;
    let id = this.count;
    this.count = id + 1;
    unsafe { this.kind[id] = k;
    this.namePtr[id] = ptr;
    this.nameLen[id] = len;
    this.intVal[id] = iv;
    this.arg0[id] = a0;
    this.arg1[id] = a1;
    this.parent[id] = id;
    this.edgeHead[id] = -1; }
    return id;
  }

  internIdent(name: String): i32 {
    return this.internRaw(TERM_IDENT, name.data as usize, name.len as i32, 0, -1, -1);
  }

  internInt(val: i32): i32 {
    return this.internRaw(TERM_INT, 0, 0, val, -1, -1);
  }

  internCall1(fnName: String, a0: i32): i32 {
    if (a0 < 0) return -1;
    return this.internRaw(TERM_CALL, fnName.data as usize, fnName.len as i32, 0, a0, -1);
  }

  internCall2(fnName: String, a0: i32, a1: i32): i32 {
    if (a0 < 0 || a1 < 0) return -1;
    return this.internRaw(TERM_CALL, fnName.data as usize, fnName.len as i32, 0, a0, a1);
  }

  assertEqTerms(a: i32, b: i32): void {
    if (a >= 0 && b >= 0) this.merge(a, b);
  }

  assertNeqTerms(a: i32, b: i32): void {
    if (a >= 0 && b >= 0) {
      this.diseqs = new EufDiseq(a, b, this.diseqs);
    }
  }

  private addDirectedEdge(srcId: i32, dstId: i32, kind: i32, dir: i32, a0A: i32, a0B: i32, a1A: i32, a1B: i32): void {
    if (this.edgeCount >= EUF_MAX_EDGES || srcId < 0 || dstId < 0) return;
    let e = this.edgeCount;
    this.edgeCount = e + 1;
    unsafe {
      this.edgeTo[e] = dstId;
      this.edgeKind[e] = kind;
      this.edgeDir[e] = dir;
      this.edgeArg0A[e] = a0A;
      this.edgeArg0B[e] = a0B;
      this.edgeArg1A[e] = a1A;
      this.edgeArg1B[e] = a1B;
      this.edgeNext[e] = this.edgeHead[srcId];
      this.edgeHead[srcId] = e;
    }
  }

  private recordProofEdge(u: i32, v: i32, kind: i32, a0A: i32, a0B: i32, a1A: i32, a1B: i32): void {
    this.addDirectedEdge(u, v, kind, 1, a0A, a0B, a1A, a1B);
    this.addDirectedEdge(v, u, kind, -1, a0B, a0A, a1B, a1A);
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
    if (ra < 0 || rb < 0) return;
    if (this.hypCount < EUF_MAX_EDGES) {
      unsafe {
        this.hypA[this.hypCount] = a;
        this.hypB[this.hypCount] = b;
      }
      this.hypCount = this.hypCount + 1;
    }
    if (ra == rb) return;
    this.recordProofEdge(a, b, EUF_PROOF_HYP, -1, -1, -1, -1);
    unsafe { this.parent[rb] = ra; }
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
        unsafe { let ki = this.kind[i];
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
                this.recordProofEdge(i, j, EUF_PROOF_CONG, this.arg0[i], this.arg0[j], this.arg1[i], this.arg1[j]);
                this.parent[this.find(j)] = ri;
                changed = true;
              }
            }
            j += 1;
          }
        } }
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
      unsafe { if (this.kind[i] == TERM_INT) {
        let r = this.find(i);
        if (r == ra) { hasIntA = true; intA = this.intVal[i]; }
        if (r == rb) { hasIntB = true; intB = this.intVal[i]; }
      } }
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
    this.edgeCount = 0;
    this.hypCount = 0;
    unsafe {
      for (let i = 0; i < EUF_MAX_TERMS; i += 1) this.edgeHead[i] = -1;
    }
    this.stores = null;
    this.diseqs = null;
  }

  hasHypEdge(a: i32, b: i32): bool {
    unsafe {
      for (let h = 0; h < this.hypCount; h += 1) {
        if (this.hypA[h] == a && this.hypB[h] == b) return true;
      }
    }
    return false;
  }

  private emitStep(
    kind: i32,
    lhs: i32,
    rhs: i32,
    prem0: i32,
    prem1: i32,
    idBox: i32*,
    headRef: usize*,
    tailRef: usize*
  ): i32 {
    unsafe {
      let id = idBox[0];
      idBox[0] = id + 1;
      let step = new EufProofStep(id, kind, lhs, rhs, prem0, prem1, null);
      if (headRef[0] == (0 as usize)) {
        headRef[0] = step as usize;
        tailRef[0] = step as usize;
      } else {
        let t = tailRef[0] as EufProofStep;
        t.next = step;
        tailRef[0] = step as usize;
      }
      return id;
    }
  }

  private proveEqRec(
    a: i32,
    b: i32,
    depth: i32,
    idBox: i32*,
    headRef: usize*,
    tailRef: usize*
  ): i32 {
    if (a < 0 || b < 0 || depth > 24) return -1;
    if (a == b) {
      return this.emitStep(EUF_PROOF_REFL, a, b, -1, -1, idBox, headRef, tailRef);
    }
    unsafe {
      // BFS through the acyclic proof forest from `a` to `b`
      let vis = alloc((EUF_MAX_TERMS as usize)) as u8*;
      let prevNode = alloc((EUF_MAX_TERMS as usize) * 4) as i32*;
      let prevEdge = alloc((EUF_MAX_TERMS as usize) * 4) as i32*;
      let queue = alloc((EUF_MAX_TERMS as usize) * 4) as i32*;
      for (let i = 0; i < this.count; i += 1) {
        vis[i] = 0 as u8;
        prevNode[i] = -1;
        prevEdge[i] = -1;
      }
      let qh = 0;
      let qt = 0;
      vis[a] = 1 as u8;
      queue[qt] = a;
      qt += 1;
      let found = false;
      while (qh < qt) {
        let u = queue[qh];
        qh += 1;
        if (u == b) { found = true; break; }
        let e = this.edgeHead[u];
        while (e != -1) {
          let v = this.edgeTo[e];
          if (vis[v] == (0 as u8)) {
            vis[v] = 1 as u8;
            prevNode[v] = u;
            prevEdge[v] = e;
            queue[qt] = v;
            qt += 1;
          }
          e = this.edgeNext[e];
        }
      }
      if (!found) return -1;

      // Reconstruct path edges forward from `a` to `b`
      let pathLen = 0;
      let pathU = alloc((EUF_MAX_TERMS as usize) * 4) as i32*;
      let pathV = alloc((EUF_MAX_TERMS as usize) * 4) as i32*;
      let pathE = alloc((EUF_MAX_TERMS as usize) * 4) as i32*;
      let cur = b;
      while (cur != a) {
        let pu = prevNode[cur];
        let pe = prevEdge[cur];
        pathU[pathLen] = pu;
        pathV[pathLen] = cur;
        pathE[pathLen] = pe;
        pathLen += 1;
        cur = pu;
      }

      let accStep = -1;
      let idx = pathLen - 1;
      while (idx >= 0) {
        let u = pathU[idx];
        let v = pathV[idx];
        let e = pathE[idx];
        let ek = this.edgeKind[e];
        let edir = this.edgeDir[e];
        let stepId = -1;
        if (ek == EUF_PROOF_HYP) {
          if (edir > 0) {
            stepId = this.emitStep(EUF_PROOF_HYP, u, v, -1, -1, idBox, headRef, tailRef);
          } else {
            let fwd = this.emitStep(EUF_PROOF_HYP, v, u, -1, -1, idBox, headRef, tailRef);
            stepId = this.emitStep(EUF_PROOF_SYMM, u, v, fwd, -1, idBox, headRef, tailRef);
          }
        } else if (ek == EUF_PROOF_CONG) {
          let p0 = -1;
          let p1 = -1;
          let a0A = this.edgeArg0A[e];
          let a0B = this.edgeArg0B[e];
          let a1A = this.edgeArg1A[e];
          let a1B = this.edgeArg1B[e];
          if (a0A >= 0 && a0B >= 0 && a0A != a0B) {
            p0 = this.proveEqRec(a0A, a0B, depth + 1, idBox, headRef, tailRef);
            if (p0 < 0) return -1;
          }
          if (a1A >= 0 && a1B >= 0 && a1A != a1B) {
            p1 = this.proveEqRec(a1A, a1B, depth + 1, idBox, headRef, tailRef);
            if (p1 < 0) return -1;
          }
          stepId = this.emitStep(EUF_PROOF_CONG, u, v, p0, p1, idBox, headRef, tailRef);
        }
        if (stepId < 0) return -1;
        if (accStep < 0) {
          accStep = stepId;
        } else {
          accStep = this.emitStep(EUF_PROOF_TRANS, a, v, accStep, stepId, idBox, headRef, tailRef);
        }
        idx -= 1;
      }
      return accStep;
    }
  }

  // Emit an explicit ordered chain of EufProofStep nodes proving `a == b`.
  // Returns head of linked list (ending with conclusion `lhs == a, rhs == b`), or null if unproved.
  proveEquality(a: i32, b: i32): EufProofStep? {
    if (!this.areEqual(a, b)) return null;
    unsafe {
      let idBox = alloc(4 as usize) as i32*;
      let headRef = alloc(8 as usize) as usize*;
      let tailRef = alloc(8 as usize) as usize*;
      idBox[0] = 0;
      headRef[0] = 0 as usize;
      tailRef[0] = 0 as usize;
      let lastId = this.proveEqRec(a, b, 0, idBox, headRef, tailRef);
      if (lastId < 0 || headRef[0] == (0 as usize)) return null;
      return headRef[0] as EufProofStep;
    }
  }

  forgetVar(name: String): void {
    if (this.count == 0 && this.stores == null && this.diseqs == null) return;
    let np = name.data as usize;
    let nl = name.len as i32;
    let i: i32 = 0;
    while (i < this.count) {
      unsafe { if (this.kind[i] == TERM_IDENT && this.sameName(i, np, nl)) {
        this.reset();
        return;
      } }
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

// Independent TCB checker for an explicit EUF proof chain (REFL/HYP/SYMM/TRANS/CONG).
// Verifies every step strictly against earlier steps and recorded hypotheses in `ctx`,
// and confirms the final step proves `goalA == goalB`.
export function verifyEufProofChain(
  ctx: EufContext,
  steps: EufProofStep?,
  goalA: i32,
  goalB: i32
): bool {
  if (steps == null) return false;
  let maxSteps = 512;
  unsafe {
    let okFlag = alloc(maxSteps as usize) as u8*;
    let sLhs = alloc((maxSteps as usize) * 4) as i32*;
    let sRhs = alloc((maxSteps as usize) * 4) as i32*;
    for (let i = 0; i < maxSteps; i += 1) {
      okFlag[i] = 0 as u8;
      sLhs[i] = -1;
      sRhs[i] = -1;
    }
    let lastL = -1;
    let lastR = -1;
    let cur: EufProofStep? = steps;
    let seen = 0;
    while (cur != null) {
      let sid = cur.id;
      if (sid < 0 || sid >= maxSteps || seen >= maxSteps) return false;
      let k = cur.kind;
      let l = cur.lhs;
      let r = cur.rhs;
      let p0 = cur.prem0;
      let p1 = cur.prem1;
      if (l < 0 || l >= ctx.count || r < 0 || r >= ctx.count) return false;
      if (k == EUF_PROOF_REFL) {
        if (l != r) return false;
      } else if (k == EUF_PROOF_HYP) {
        if (!ctx.hasHypEdge(l, r)) return false;
      } else if (k == EUF_PROOF_SYMM) {
        if (p0 < 0 || p0 >= maxSteps || okFlag[p0] == (0 as u8)) return false;
        if (sLhs[p0] != r || sRhs[p0] != l) return false;
      } else if (k == EUF_PROOF_TRANS) {
        if (p0 < 0 || p0 >= maxSteps || okFlag[p0] == (0 as u8)) return false;
        if (p1 < 0 || p1 >= maxSteps || okFlag[p1] == (0 as u8)) return false;
        if (sLhs[p0] != l || sRhs[p0] != sLhs[p1] || sRhs[p1] != r) return false;
      } else if (k == EUF_PROOF_CONG) {
        let kl = ctx.kind[l];
        let kr = ctx.kind[r];
        if (kl != kr) return false;
        if (kl != TERM_MEMBER && kl != TERM_INDEX && kl != TERM_CALL) return false;
        if (!ctx.sameName(r, ctx.namePtr[l], ctx.nameLen[l])) return false;
        let la0 = ctx.arg0[l];
        let ra0 = ctx.arg0[r];
        if (la0 >= 0 || ra0 >= 0) {
          if (la0 < 0 || ra0 < 0) return false;
          if (la0 != ra0) {
            if (p0 < 0 || p0 >= maxSteps || okFlag[p0] == (0 as u8)) return false;
            if (sLhs[p0] != la0 || sRhs[p0] != ra0) return false;
          }
        }
        let la1 = ctx.arg1[l];
        let ra1 = ctx.arg1[r];
        if (la1 >= 0 || ra1 >= 0) {
          if (la1 < 0 || ra1 < 0) return false;
          if (la1 != ra1) {
            if (p1 < 0 || p1 >= maxSteps || okFlag[p1] == (0 as u8)) return false;
            if (sLhs[p1] != la1 || sRhs[p1] != ra1) return false;
          }
        }
      } else {
        return false;
      }
      okFlag[sid] = 1 as u8;
      sLhs[sid] = l;
      sRhs[sid] = r;
      lastL = l;
      lastR = r;
      seen += 1;
      cur = cur.next;
    }
    return seen > 0 && lastL == goalA && lastR == goalB;
  }
}
