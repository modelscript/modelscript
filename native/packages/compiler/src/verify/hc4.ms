// SPDX-License-Identifier: AGPL-3.0-or-later
// HC4 Hull-Consistency Contractor over nonlinear expression DAGs.
// Uses outward-rounded IEEE-754 interval arithmetic from `interval.ms`.
// Stage-0 compatible: flat SoA linear-memory arenas, zero generics.
import { alloc } from "@modelscript/std/mem/arena";
import {
  Interval,
  f64NegInf,
  f64PosInf,
  ivAdd,
  ivConst,
  ivContainsZero,
  ivDiv,
  ivHasNaN,
  ivIntersect,
  ivIsEmpty,
  ivIsFinite,
  ivMul,
  ivNeg,
  ivRange,
  ivSub,
  ivTop,
  nextDown,
  nextUp,
} from "./interval";

export const HC4_EMPTY: i32 = 0;
export const HC4_CONTRACTED: i32 = 1;
export const HC4_UNCHANGED: i32 = 2;

export const HC4_VAR: i32 = 0;
export const HC4_CONST: i32 = 1;
export const HC4_NEG: i32 = 2;
export const HC4_ADD: i32 = 3;
export const HC4_SUB: i32 = 4;
export const HC4_MUL: i32 = 5;
export const HC4_DIV: i32 = 6;
export const HC4_SQR: i32 = 7;
export const HC4_POW_INT: i32 = 8;

export const HC4_EQ: i32 = 0;
export const HC4_LE: i32 = 1;
export const HC4_LT: i32 = 2;
export const HC4_GE: i32 = 3;
export const HC4_GT: i32 = 4;

const HC4_MAX_VARS: i32 = 32;
const HC4_MAX_NODES: i32 = 256;
const HC4_MAX_CONSTR: i32 = 64;

function hc4F64Abs(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

export function hc4Sqrt(x: f64): f64 {
  if (x <= 0.0) return 0.0;
  if (!ivIsFinite(x)) return x;
  let g = x if x >= 1.0 else 1.0;
  for (let i = 0; i < 64; i += 1) {
    let nextG = 0.5 * (g + x / g);
    let diff = hc4F64Abs(nextG - g);
    g = nextG;
    if (diff <= g * 1.0e-15) break;
  }
  return g;
}

function hc4PowIntF64(x: f64, eIn: i32): f64 {
  let e = eIn;
  if (e == 0) return 1.0;
  let res = 1.0;
  let base = x;
  while (e > 0) {
    if ((e & 1) != 0) res = res * base;
    base = base * base;
    e = e >> 1;
  }
  return res;
}

function hc4NthRoot(x: f64, n: i32): f64 {
  if (n <= 0) return 0.0;
  if (n == 1) return x;
  if (n == 2) return hc4Sqrt(x);
  if (x == 0.0) return 0.0;
  let neg = x < 0.0;
  let ax = -x if neg else x;
  if (!ivIsFinite(ax)) return x;
  let g = ax if ax >= 1.0 else 1.0;
  let nf = n as f64;
  for (let i = 0; i < 64; i += 1) {
    let p = hc4PowIntF64(g, n - 1);
    if (p == 0.0) break;
    let nextG = ((nf - 1.0) * g + ax / p) / nf;
    let diff = hc4F64Abs(nextG - g);
    g = nextG;
    if (diff <= g * 1.0e-14) break;
  }
  return -g if neg else g;
}

export function hc4IvSqr(a: Interval): Interval {
  if (ivHasNaN(a)) return ivTop();
  if (ivIsEmpty(a)) return ivRange(1.0, 0.0);
  let l2 = a.lo * a.lo;
  let h2 = a.hi * a.hi;
  if (a.lo <= 0.0 && a.hi >= 0.0) {
    let mx = l2 if l2 > h2 else h2;
    return ivRange(0.0, nextUp(mx));
  }
  let mn = l2 if l2 < h2 else h2;
  let mx = l2 if l2 > h2 else h2;
  let rlo = nextDown(mn);
  if (rlo < 0.0) rlo = 0.0;
  return ivRange(rlo, nextUp(mx));
}

export function hc4IvPowInt(a: Interval, e: i32): Interval {
  if (ivHasNaN(a)) return ivTop();
  if (ivIsEmpty(a)) return ivRange(1.0, 0.0);
  if (e == 0) return ivConst(1.0);
  if (e == 1) return ivRange(a.lo, a.hi);
  if (e == 2) return hc4IvSqr(a);
  if (e < 0) return ivTop();
  if ((e & 1) == 0) {
    let pl = hc4PowIntF64(a.lo, e);
    let ph = hc4PowIntF64(a.hi, e);
    if (a.lo <= 0.0 && a.hi >= 0.0) {
      let mx = pl if pl > ph else ph;
      return ivRange(0.0, nextUp(mx));
    }
    let mn = pl if pl < ph else ph;
    let mx = pl if pl > ph else ph;
    let rlo = nextDown(mn);
    if (rlo < 0.0) rlo = 0.0;
    return ivRange(rlo, nextUp(mx));
  }
  let pl = hc4PowIntF64(a.lo, e);
  let ph = hc4PowIntF64(a.hi, e);
  return ivRange(nextDown(pl), nextUp(ph));
}

// Compute tight outward hull for x in `x * y in z`.
function hc4RevMulArg(x: Interval, y: Interval, z: Interval): Interval {
  if (ivIsEmpty(x) || ivIsEmpty(y) || ivIsEmpty(z)) return ivRange(1.0, 0.0);
  if (ivContainsZero(y)) {
    if (y.lo == 0.0 && y.hi == 0.0) {
      if (ivContainsZero(z)) return ivRange(x.lo, x.hi);
      return ivRange(1.0, 0.0);
    }
    if (!ivContainsZero(z)) {
      // Split y into negative part [y.lo, 0) and positive part (0, y.hi]
      let hasNeg = y.lo < 0.0;
      let hasPos = y.hi > 0.0;
      let res = ivRange(1.0, 0.0);
      if (hasPos) {
        let q = ivDiv(z, ivRange(0.0, y.hi));
        // Since z excludes 0, refine bound conservatively:
        let qLo: f64 = f64NegInf();
        let qHi: f64 = f64PosInf();
        if (z.lo > 0.0) {
          qLo = nextDown(z.lo / y.hi);
        } else if (z.hi < 0.0) {
          qHi = nextUp(z.hi / y.hi);
        }
        q = ivIntersect(x, ivRange(qLo, qHi));
        if (!ivIsEmpty(q)) res = q;
      }
      if (hasNeg) {
        let qLo: f64 = f64NegInf();
        let qHi: f64 = f64PosInf();
        if (z.lo > 0.0) {
          qHi = nextUp(z.lo / y.lo);
        } else if (z.hi < 0.0) {
          qLo = nextDown(z.hi / y.lo);
        }
        let q = ivIntersect(x, ivRange(qLo, qHi));
        if (!ivIsEmpty(q)) {
          if (ivIsEmpty(res)) res = q;
          else {
            let lo = res.lo if res.lo < q.lo else q.lo;
            let hi = res.hi if res.hi > q.hi else q.hi;
            res = ivRange(lo, hi);
          }
        }
      }
      return res;
    }
    return ivRange(x.lo, x.hi);
  }
  return ivIntersect(x, ivDiv(z, y));
}

export class Hc4Contractor {
  varCount: i32;
  varLo: f64*;
  varHi: f64*;
  nodeCount: i32;
  nKind: i32*;
  nLeft: i32*;
  nRight: i32*;
  nInt: i32*;
  nConst: f64*;
  evalLo: f64*;
  evalHi: f64*;
  cCount: i32;
  cRoot: i32*;
  cOp: i32*;

  constructor() {
    this.varCount = 0;
    this.nodeCount = 0;
    this.cCount = 0;
    unsafe {
      this.varLo = alloc((HC4_MAX_VARS as usize) * 8) as f64*;
      this.varHi = alloc((HC4_MAX_VARS as usize) * 8) as f64*;
      this.nKind = alloc((HC4_MAX_NODES as usize) * 4) as i32*;
      this.nLeft = alloc((HC4_MAX_NODES as usize) * 4) as i32*;
      this.nRight = alloc((HC4_MAX_NODES as usize) * 4) as i32*;
      this.nInt = alloc((HC4_MAX_NODES as usize) * 4) as i32*;
      this.nConst = alloc((HC4_MAX_NODES as usize) * 8) as f64*;
      this.evalLo = alloc((HC4_MAX_NODES as usize) * 8) as f64*;
      this.evalHi = alloc((HC4_MAX_NODES as usize) * 8) as f64*;
      this.cRoot = alloc((HC4_MAX_CONSTR as usize) * 4) as i32*;
      this.cOp = alloc((HC4_MAX_CONSTR as usize) * 4) as i32*;
    }
  }

  reset(): void {
    this.varCount = 0;
    this.nodeCount = 0;
    this.cCount = 0;
  }

  addVar(lo: f64, hi: f64): i32 {
    if (this.varCount >= HC4_MAX_VARS) return -1;
    let id = this.varCount;
    this.varCount = id + 1;
    unsafe {
      this.varLo[id] = lo;
      this.varHi[id] = hi;
    }
    return id;
  }

  setVarBounds(v: i32, lo: f64, hi: f64): void {
    if (v < 0 || v >= this.varCount) return;
    unsafe {
      this.varLo[v] = lo;
      this.varHi[v] = hi;
    }
  }

  getVarLo(v: i32): f64 {
    if (v < 0 || v >= this.varCount) return f64NegInf();
    unsafe { return this.varLo[v]; }
  }

  getVarHi(v: i32): f64 {
    if (v < 0 || v >= this.varCount) return f64PosInf();
    unsafe { return this.varHi[v]; }
  }

  snapshotVars(outLo: f64*, outHi: f64*): void {
    unsafe {
      for (let v = 0; v < this.varCount; v += 1) {
        outLo[v] = this.varLo[v];
        outHi[v] = this.varHi[v];
      }
    }
  }

  restoreVars(inLo: f64*, inHi: f64*): void {
    unsafe {
      for (let v = 0; v < this.varCount; v += 1) {
        this.varLo[v] = inLo[v];
        this.varHi[v] = inHi[v];
      }
    }
  }

  private addNodeRaw(kind: i32, left: i32, right: i32, iv: i32, cv: f64): i32 {
    if (this.nodeCount >= HC4_MAX_NODES) return -1;
    let id = this.nodeCount;
    this.nodeCount = id + 1;
    unsafe {
      this.nKind[id] = kind;
      this.nLeft[id] = left;
      this.nRight[id] = right;
      this.nInt[id] = iv;
      this.nConst[id] = cv;
      this.evalLo[id] = f64NegInf();
      this.evalHi[id] = f64PosInf();
    }
    return id;
  }

  varNode(v: i32): i32 { return this.addNodeRaw(HC4_VAR, -1, -1, v, 0.0); }
  constNode(c: f64): i32 { return this.addNodeRaw(HC4_CONST, -1, -1, 0, c); }
  negNode(a: i32): i32 { return this.addNodeRaw(HC4_NEG, a, -1, 0, 0.0); }
  addNode(a: i32, b: i32): i32 { return this.addNodeRaw(HC4_ADD, a, b, 0, 0.0); }
  subNode(a: i32, b: i32): i32 { return this.addNodeRaw(HC4_SUB, a, b, 0, 0.0); }
  mulNode(a: i32, b: i32): i32 {
    if (a == b) return this.sqrNode(a);
    return this.addNodeRaw(HC4_MUL, a, b, 0, 0.0);
  }
  divNode(a: i32, b: i32): i32 { return this.addNodeRaw(HC4_DIV, a, b, 0, 0.0); }
  sqrNode(a: i32): i32 { return this.addNodeRaw(HC4_SQR, a, -1, 0, 0.0); }
  powIntNode(a: i32, exp: i32): i32 { return this.addNodeRaw(HC4_POW_INT, a, -1, exp, 0.0); }

  // Adds constraint `root <op> 0`.
  addConstraint(root: i32, op: i32): i32 {
    if (root < 0 || this.cCount >= HC4_MAX_CONSTR) return -1;
    let id = this.cCount;
    this.cCount = id + 1;
    unsafe {
      this.cRoot[id] = root;
      this.cOp[id] = op;
    }
    return id;
  }

  evalForward(nodeId: i32): Interval {
    if (nodeId < 0 || nodeId >= this.nodeCount) return ivTop();
    unsafe {
      let k = this.nKind[nodeId];
      let res = ivTop();
      if (k == HC4_VAR) {
        let v = this.nInt[nodeId];
        res = ivRange(this.varLo[v], this.varHi[v]);
      } else if (k == HC4_CONST) {
        res = ivConst(this.nConst[nodeId]);
      } else if (k == HC4_NEG) {
        res = ivNeg(this.evalForward(this.nLeft[nodeId]));
      } else if (k == HC4_ADD) {
        let li = this.evalForward(this.nLeft[nodeId]);
        let ri = this.evalForward(this.nRight[nodeId]);
        res = ivAdd(li, ri);
        if (li.lo >= 0.0 && ri.lo >= 0.0 && res.lo < 0.0) res = ivRange(0.0, res.hi);
        if (li.hi <= 0.0 && ri.hi <= 0.0 && res.hi > 0.0) res = ivRange(res.lo, 0.0);
      } else if (k == HC4_SUB) {
        let li = this.evalForward(this.nLeft[nodeId]);
        let ri = this.evalForward(this.nRight[nodeId]);
        res = ivSub(li, ri);
        if (li.lo >= 0.0 && ri.hi <= 0.0 && res.lo < 0.0) res = ivRange(0.0, res.hi);
        if (li.hi <= 0.0 && ri.lo >= 0.0 && res.hi > 0.0) res = ivRange(res.lo, 0.0);
      } else if (k == HC4_MUL) {
        let l = this.nLeft[nodeId];
        let r = this.nRight[nodeId];
        if (l == r) {
          res = hc4IvSqr(this.evalForward(l));
        } else {
          let li = this.evalForward(l);
          let ri = this.evalForward(r);
          res = ivMul(li, ri);
          if (((li.lo >= 0.0 && ri.lo >= 0.0) || (li.hi <= 0.0 && ri.hi <= 0.0)) && res.lo < 0.0) {
            res = ivRange(0.0, res.hi);
          }
          if (((li.lo >= 0.0 && ri.hi <= 0.0) || (li.hi <= 0.0 && ri.lo >= 0.0)) && res.hi > 0.0) {
            res = ivRange(res.lo, 0.0);
          }
        }
      } else if (k == HC4_DIV) {
        res = ivDiv(this.evalForward(this.nLeft[nodeId]), this.evalForward(this.nRight[nodeId]));
      } else if (k == HC4_SQR) {
        res = hc4IvSqr(this.evalForward(this.nLeft[nodeId]));
      } else if (k == HC4_POW_INT) {
        res = hc4IvPowInt(this.evalForward(this.nLeft[nodeId]), this.nInt[nodeId]);
      }
      this.evalLo[nodeId] = res.lo;
      this.evalHi[nodeId] = res.hi;
      return res;
    }
  }

  // Exact point evaluation at `pt[0..varCount]`.
  evalPoint(nodeId: i32, pt: f64*): f64 {
    if (nodeId < 0 || nodeId >= this.nodeCount) return 0.0;
    unsafe {
      let k = this.nKind[nodeId];
      if (k == HC4_VAR) return pt[this.nInt[nodeId]];
      if (k == HC4_CONST) return this.nConst[nodeId];
      if (k == HC4_NEG) return -this.evalPoint(this.nLeft[nodeId], pt);
      if (k == HC4_ADD) return this.evalPoint(this.nLeft[nodeId], pt) + this.evalPoint(this.nRight[nodeId], pt);
      if (k == HC4_SUB) return this.evalPoint(this.nLeft[nodeId], pt) - this.evalPoint(this.nRight[nodeId], pt);
      if (k == HC4_MUL) return this.evalPoint(this.nLeft[nodeId], pt) * this.evalPoint(this.nRight[nodeId], pt);
      if (k == HC4_DIV) return this.evalPoint(this.nLeft[nodeId], pt) / this.evalPoint(this.nRight[nodeId], pt);
      if (k == HC4_SQR) {
        let x = this.evalPoint(this.nLeft[nodeId], pt);
        return x * x;
      }
      if (k == HC4_POW_INT) {
        return hc4PowIntF64(this.evalPoint(this.nLeft[nodeId], pt), this.nInt[nodeId]);
      }
    }
    return 0.0;
  }

  // Backward projection tightening; returns false if domain becomes empty.
  projectBackward(nodeId: i32, target: Interval): bool {
    if (nodeId < 0 || nodeId >= this.nodeCount) return true;
    unsafe {
      let cur = ivIntersect(ivRange(this.evalLo[nodeId], this.evalHi[nodeId]), target);
      if (ivIsEmpty(cur)) return false;
      this.evalLo[nodeId] = cur.lo;
      this.evalHi[nodeId] = cur.hi;

      let k = this.nKind[nodeId];
      if (k == HC4_VAR) {
        let v = this.nInt[nodeId];
        let nb = ivIntersect(ivRange(this.varLo[v], this.varHi[v]), cur);
        if (ivIsEmpty(nb)) return false;
        this.varLo[v] = nb.lo;
        this.varHi[v] = nb.hi;
        return true;
      }
      if (k == HC4_CONST) {
        let c = ivConst(this.nConst[nodeId]);
        return !ivIsEmpty(ivIntersect(c, cur));
      }
      if (k == HC4_NEG) {
        return this.projectBackward(this.nLeft[nodeId], ivNeg(cur));
      }
      if (k == HC4_ADD) {
        let l = this.nLeft[nodeId];
        let r = this.nRight[nodeId];
        let li = ivRange(this.evalLo[l], this.evalHi[l]);
        let ri = ivRange(this.evalLo[r], this.evalHi[r]);
        let nl = ivIntersect(li, ivSub(cur, ri));
        if (ivIsEmpty(nl)) return false;
        if (!this.projectBackward(l, nl)) return false;
        let li2 = ivRange(this.evalLo[l], this.evalHi[l]);
        let nr = ivIntersect(ri, ivSub(cur, li2));
        if (ivIsEmpty(nr)) return false;
        return this.projectBackward(r, nr);
      }
      if (k == HC4_SUB) {
        let l = this.nLeft[nodeId];
        let r = this.nRight[nodeId];
        let li = ivRange(this.evalLo[l], this.evalHi[l]);
        let ri = ivRange(this.evalLo[r], this.evalHi[r]);
        let nl = ivIntersect(li, ivAdd(cur, ri));
        if (ivIsEmpty(nl)) return false;
        if (!this.projectBackward(l, nl)) return false;
        let li2 = ivRange(this.evalLo[l], this.evalHi[l]);
        let nr = ivIntersect(ri, ivSub(li2, cur));
        if (ivIsEmpty(nr)) return false;
        return this.projectBackward(r, nr);
      }
      if (k == HC4_MUL) {
        let l = this.nLeft[nodeId];
        let r = this.nRight[nodeId];
        let li = ivRange(this.evalLo[l], this.evalHi[l]);
        let ri = ivRange(this.evalLo[r], this.evalHi[r]);
        let nl = hc4RevMulArg(li, ri, cur);
        if (ivIsEmpty(nl)) return false;
        if (!this.projectBackward(l, nl)) return false;
        let li2 = ivRange(this.evalLo[l], this.evalHi[l]);
        let nr = hc4RevMulArg(ri, li2, cur);
        if (ivIsEmpty(nr)) return false;
        return this.projectBackward(r, nr);
      }
      if (k == HC4_DIV) {
        let l = this.nLeft[nodeId];
        let r = this.nRight[nodeId];
        let li = ivRange(this.evalLo[l], this.evalHi[l]);
        let ri = ivRange(this.evalLo[r], this.evalHi[r]);
        let nl = ivIntersect(li, ivMul(cur, ri));
        if (ivIsEmpty(nl)) return false;
        if (!this.projectBackward(l, nl)) return false;
        if (!ivContainsZero(cur)) {
          let li2 = ivRange(this.evalLo[l], this.evalHi[l]);
          let nr = ivIntersect(ri, ivDiv(li2, cur));
          if (ivIsEmpty(nr)) return false;
          return this.projectBackward(r, nr);
        }
        return true;
      }
      if (k == HC4_SQR) {
        let l = this.nLeft[nodeId];
        if (cur.hi < 0.0) return false;
        let li = ivRange(this.evalLo[l], this.evalHi[l]);
        let zlo = cur.lo if cur.lo > 0.0 else 0.0;
        let rHi = nextUp(hc4Sqrt(cur.hi)) if ivIsFinite(cur.hi) else f64PosInf();
        let rLo = nextDown(hc4Sqrt(zlo));
        if (rLo < 0.0) rLo = 0.0;
        let lo = li.lo if li.lo > -rHi else -rHi;
        let hi = li.hi if li.hi < rHi else rHi;
        if (lo > hi) return false;
        if (rLo > 0.0) {
          // If the entire box lies strictly inside (-rLo, rLo), it is empty!
          if (lo > -rLo && hi < rLo) return false;
          if (lo > -rLo && lo < rLo) lo = rLo;
          if (hi < rLo && hi > -rLo) hi = -rLo;
          if (lo > hi) return false;
        }
        return this.projectBackward(l, ivRange(lo, hi));
      }
      if (k == HC4_POW_INT) {
        let l = this.nLeft[nodeId];
        let e = this.nInt[nodeId];
        let li = ivRange(this.evalLo[l], this.evalHi[l]);
        if (e == 2) {
          if (cur.hi < 0.0) return false;
          let zlo = cur.lo if cur.lo > 0.0 else 0.0;
          let rHi = nextUp(hc4Sqrt(cur.hi)) if ivIsFinite(cur.hi) else f64PosInf();
          let rLo = nextDown(hc4Sqrt(zlo));
          if (rLo < 0.0) rLo = 0.0;
          let lo = li.lo if li.lo > -rHi else -rHi;
          let hi = li.hi if li.hi < rHi else rHi;
          if (lo > hi) return false;
          if (rLo > 0.0) {
            if (lo > -rLo && hi < rLo) return false;
            if (lo > -rLo && lo < rLo) lo = rLo;
            if (hi < rLo && hi > -rLo) hi = -rLo;
            if (lo > hi) return false;
          }
          return this.projectBackward(l, ivRange(lo, hi));
        }
        if (e > 0 && (e & 1) == 0) {
          if (cur.hi < 0.0) return false;
          let zlo = cur.lo if cur.lo > 0.0 else 0.0;
          let rHi = nextUp(hc4NthRoot(cur.hi, e)) if ivIsFinite(cur.hi) else f64PosInf();
          let rLo = nextDown(hc4NthRoot(zlo, e));
          if (rLo < 0.0) rLo = 0.0;
          let lo = li.lo if li.lo > -rHi else -rHi;
          let hi = li.hi if li.hi < rHi else rHi;
          if (lo > hi) return false;
          if (rLo > 0.0) {
            if (lo > -rLo && hi < rLo) return false;
            if (lo > -rLo && lo < rLo) lo = rLo;
            if (hi < rLo && hi > -rLo) hi = -rLo;
            if (lo > hi) return false;
          }
          return this.projectBackward(l, ivRange(lo, hi));
        }
        if (e > 0 && (e & 1) == 1) {
          let rLo = nextDown(hc4NthRoot(cur.lo, e)) if ivIsFinite(cur.lo) else f64NegInf();
          let rHi = nextUp(hc4NthRoot(cur.hi, e)) if ivIsFinite(cur.hi) else f64PosInf();
          let nb = ivIntersect(li, ivRange(rLo, rHi));
          if (ivIsEmpty(nb)) return false;
          return this.projectBackward(l, nb);
        }
        return true;
      }
    }
    return true;
  }

  // Run one HC4-revise sweep over all constraints.
  contractOnce(): i32 {
    unsafe {
      let oldLo = alloc(((this.varCount if this.varCount > 0 else 1) as usize) * 8) as f64*;
      let oldHi = alloc(((this.varCount if this.varCount > 0 else 1) as usize) * 8) as f64*;
      this.snapshotVars(oldLo, oldHi);

      for (let c = 0; c < this.cCount; c += 1) {
        let root = this.cRoot[c];
        let op = this.cOp[c];
        let ev = this.evalForward(root);
        if (ivIsEmpty(ev)) return HC4_EMPTY;
        // Strict root checks before projection
        if (op == HC4_LT && ev.lo >= 0.0) return HC4_EMPTY;
        if (op == HC4_GT && ev.hi <= 0.0) return HC4_EMPTY;
        if (op == HC4_LE && ev.lo > 0.0) return HC4_EMPTY;
        if (op == HC4_GE && ev.hi < 0.0) return HC4_EMPTY;
        if (op == HC4_EQ && (ev.lo > 0.0 || ev.hi < 0.0)) return HC4_EMPTY;

        let target = ivTop();
        if (op == HC4_EQ) target = ivRange(0.0, 0.0);
        else if (op == HC4_LE || op == HC4_LT) target = ivRange(f64NegInf(), 0.0);
        else if (op == HC4_GE || op == HC4_GT) target = ivRange(0.0, f64PosInf());
        if (!this.projectBackward(root, target)) return HC4_EMPTY;
      }

      let changed = false;
      for (let v = 0; v < this.varCount; v += 1) {
        if (this.varLo[v] > oldLo[v] || this.varHi[v] < oldHi[v]) {
          changed = true;
          break;
        }
      }
      return HC4_CONTRACTED if changed else HC4_UNCHANGED;
    }
  }

  contract(maxIters: i32, eps: f64): i32 {
    let anyChanged = false;
    let iters = maxIters if maxIters > 0 else 1;
    unsafe {
      let prevLo = alloc(((this.varCount if this.varCount > 0 else 1) as usize) * 8) as f64*;
      let prevHi = alloc(((this.varCount if this.varCount > 0 else 1) as usize) * 8) as f64*;
      for (let it = 0; it < iters; it += 1) {
        this.snapshotVars(prevLo, prevHi);
        let st = this.contractOnce();
        if (st == HC4_EMPTY) return HC4_EMPTY;
        if (st == HC4_UNCHANGED) break;
        anyChanged = true;
        let maxGain = 0.0;
        for (let v = 0; v < this.varCount; v += 1) {
          let dl = this.varLo[v] - prevLo[v];
          let dh = prevHi[v] - this.varHi[v];
          if (ivIsFinite(dl) && dl > maxGain) maxGain = dl;
          if (ivIsFinite(dh) && dh > maxGain) maxGain = dh;
        }
        if (eps > 0.0 && maxGain < eps) break;
      }
    }
    return HC4_CONTRACTED if anyChanged else HC4_UNCHANGED;
  }

  // Returns true if all constraints are satisfied at exact point `pt` (within `tol` for ==).
  pointSatisfies(pt: f64*, tol: f64): bool {
    let eps = tol if tol >= 0.0 else 0.0;
    unsafe {
      for (let c = 0; c < this.cCount; c += 1) {
        let val = this.evalPoint(this.cRoot[c], pt);
        if (val != val) return false;
        let op = this.cOp[c];
        if (op == HC4_EQ) {
          if (hc4F64Abs(val) > eps) return false;
        } else if (op == HC4_LE) {
          if (val > eps) return false;
        } else if (op == HC4_LT) {
          if (val >= 0.0) return false;
        } else if (op == HC4_GE) {
          if (val < -eps) return false;
        } else if (op == HC4_GT) {
          if (val <= 0.0) return false;
        }
      }
    }
    return true;
  }
}
