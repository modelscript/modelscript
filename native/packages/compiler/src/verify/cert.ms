// SPDX-License-Identifier: AGPL-3.0-or-later
// Independent Proof Certificate types & TCB verifiers for Farkas (Octagon/LRA)
// and outward-rounded IEEE-754 Interval discharges.
//
// Design: `contracts.ms` extracts a `ProofCert` from the prover (Octagon DBM
// provenance or Interval enclosure) and passes it to this small, self-contained
// checker before trusting a static discharge or erasing a runtime check.
import { alloc } from "@modelscript/std/mem/arena";
import { print } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagFilePathForId } from "../diag";
import { TK_EQEQ, TK_GT, TK_GTE, TK_LT, TK_LTE, TK_NEQ } from "../parse/tokens";
import { Interval, ivIsEmpty } from "./interval";

export const CERT_NONE: i32 = 0;
export const CERT_DIRECT: i32 = 1;
export const CERT_FARKAS: i32 = 2;
export const CERT_INTERVAL: i32 = 3;
export const CERT_LRA: i32 = 4;
export const CERT_EUF: i32 = 5;
export const CERT_HORN: i32 = 6;

// Non-negative integer weight for a hypothesis in a Farkas refutation.
export class FarkasTerm {
  hypId: i32;
  coeff: i32;
  next: FarkasTerm?;

  constructor(hypId: i32, coeff: i32, next: FarkasTerm?) {
    this.hypId = hypId;
    this.coeff = coeff;
    this.next = next;
  }
}

// Exact integer-cleared LRA Farkas refutation certificate.
// Each row `t` encodes `sum_v coeffs[t*numVars + v] * x_v <= rhs[t]` with weight `weights[t] > 0`.
export class LraCertData {
  numVars: i32;
  termCount: i32;
  coeffs: i32*;
  rhs: i32*;
  weights: i32*;
  rhsSum: i32;

  constructor(numVars: i32, termCount: i32, coeffs: i32*, rhs: i32*, weights: i32*) {
    this.numVars = numVars;
    this.termCount = termCount;
    this.coeffs = coeffs;
    this.rhs = rhs;
    this.weights = weights;
    this.rhsSum = 0;
  }
}

export class ProofCert {
  kind: i32;
  fnName: String;
  goalText: String;
  fileId: i32;
  line: i32;
  col: i32;
  verified: bool;
  farkasTerms: FarkasTerm?;
  farkasRhs: i32;
  octHypI: i32*;
  octHypJ: i32*;
  octHypC: i32*;
  octHypCount: i32;
  octNumVars: i32;
  octSlack: i32;
  ivLo: f64;
  ivHi: f64;
  ivOp: i32;
  ivLLo: f64;
  ivLHi: f64;
  ivRLo: f64;
  ivRHi: f64;
  lraCert: LraCertData?;
  next: ProofCert?;

  constructor(
    kind: i32,
    fnName: String,
    goalText: String,
    fileId: i32,
    line: i32,
    col: i32,
    verified: bool
  ) {
    this.kind = kind;
    this.fnName = fnName;
    this.goalText = goalText;
    this.fileId = fileId;
    this.line = line;
    this.col = col;
    this.verified = verified;
    this.farkasTerms = null;
    this.farkasRhs = 0;
    this.octHypI = 0 as i32*;
    this.octHypJ = 0 as i32*;
    this.octHypC = 0 as i32*;
    this.octHypCount = 0;
    this.octNumVars = 0;
    this.octSlack = 0;
    this.ivLo = 0.0;
    this.ivHi = 0.0;
    this.ivOp = 0;
    this.ivLLo = 0.0;
    this.ivLHi = 0.0;
    this.ivRLo = 0.0;
    this.ivRHi = 0.0;
    this.lraCert = null;
    this.next = null;
  }
}

let gEmitCertsJson: bool = false;
let gCertsHead: ProofCert? = null;
let gCertsTail: ProofCert? = null;

export function setEmitCertsJson(on: bool): void {
  gEmitCertsJson = on;
}

export function getEmitCertsJson(): bool {
  return gEmitCertsJson;
}

export function resetProofCerts(): void {
  gCertsHead = null;
  gCertsTail = null;
}

export function recordProofCert(c: ProofCert): void {
  c.next = null;
  let t = gCertsTail;
  if (t == null) gCertsHead = c;
  else t.next = c;
  gCertsTail = c;
}

export function countVerifiedCerts(): i32 {
  let n: i32 = 0;
  let cur = gCertsHead;
  while (cur != null) {
    if (cur.verified) n += 1;
    cur = cur.next;
  }
  return n;
}

export function hasVerifiedCertForFn(fnName: String): bool {
  let cur = gCertsHead;
  while (cur != null) {
    if (cur.verified && cur.fnName.equals(fnName)) return true;
    cur = cur.next;
  }
  return false;
}

// Independent TCB checker for an Octagon Farkas certificate.
// Each base hypothesis `k` encodes `s_{hypJ[k]} - s_{hypI[k]} <= hypC[k]`.
// Verifies that summing `coeff * (s_j - s_i <= c)` over `terms` cancels all
// variables (net coefficient of each x_v is 0) and yields RHS < slackBound.
// For pure Floyd-Warshall proofs, `tightenSlack == 0` so `rhsSum < 0` strictly.
export function verifyOctFarkasCert(
  hypI: i32*,
  hypJ: i32*,
  hypC: i32*,
  hypCount: i32,
  numVars: i32,
  terms: FarkasTerm?,
  tightenSlack: i32,
  rhsOut: i32*
): bool {
  rhsOut[0] = 0;
  if (hypCount <= 0 || numVars <= 0 || terms == null) return false;
  let dim = numVars * 2;
  let coef = alloc((dim * 4) as usize) as i32*;
  let idx: i32 = 0;
  while (idx < dim) {
    coef[idx] = 0;
    idx += 1;
  }
  let rhsSum: i32 = 0;
  let cur: FarkasTerm? = terms;
  let steps: i32 = 0;
  while (cur != null) {
    let hid = cur.hypId;
    if (cur.coeff <= 0 || hid < 0 || hid >= hypCount) return false;
    let hi = hypI[hid];
    let hj = hypJ[hid];
    if (hi < 0 || hi >= dim || hj < 0 || hj >= dim) return false;
    coef[hj] = coef[hj] + cur.coeff;
    coef[hi] = coef[hi] - cur.coeff;
    rhsSum += cur.coeff * hypC[hid];
    steps += 1;
    if (steps > 4096) return false;
    cur = cur.next;
  }
  let v: i32 = 0;
  while (v < numVars) {
    // In Octagon coordinates: node 2*v is +x_v, node 2*v+1 is -x_v.
    let net = coef[v * 2] - coef[v * 2 + 1];
    if (net != 0) return false;
    v += 1;
  }
  rhsOut[0] = rhsSum;
  return rhsSum < tightenSlack;
}

// Independent TCB checker for an outward-rounded IEEE-754 interval comparison.
export function verifyIntervalCmpCert(op: i32, li: Interval, ri: Interval): bool {
  if (li.lo != li.lo || li.hi != li.hi || ri.lo != ri.lo || ri.hi != ri.hi) return false;
  if (ivIsEmpty(li) || ivIsEmpty(ri)) return false;
  if (op == TK_GT) return li.lo > ri.hi;
  if (op == TK_GTE) return li.lo >= ri.hi;
  if (op == TK_LT) return li.hi < ri.lo;
  if (op == TK_LTE) return li.hi <= ri.lo;
  if (op == TK_NEQ) return li.hi < ri.lo || li.lo > ri.hi;
  if (op == TK_EQEQ) return li.lo == li.hi && ri.lo == ri.hi && li.lo == ri.lo;
  return false;
}

// Independent exact-integer TCB verifier for an LRA Farkas refutation certificate.
// Uses i64 accumulators to prevent intermediate overflow.
export function verifyLraIntFarkasCert(d: LraCertData): bool {
  if (d.numVars <= 0 || d.termCount <= 0) return false;
  let colSum = alloc((d.numVars as usize) * 8) as i64*;
  let v: i32 = 0;
  while (v < d.numVars) {
    colSum[v] = 0 as i64;
    v += 1;
  }
  let rhsSum: i64 = 0 as i64;
  let t: i32 = 0;
  while (t < d.termCount) {
    let w = d.weights[t];
    if (w <= 0) return false;
    let w64 = w as i64;
    let rOff = t * d.numVars;
    v = 0;
    while (v < d.numVars) {
      colSum[v] = colSum[v] + w64 * (d.coeffs[rOff + v] as i64);
      v += 1;
    }
    rhsSum = rhsSum + w64 * (d.rhs[t] as i64);
    t += 1;
  }
  v = 0;
  while (v < d.numVars) {
    if (colSum[v] != (0 as i64)) return false;
    v += 1;
  }
  if (rhsSum >= (0 as i64)) return false;
  d.rhsSum = rhsSum as i32;
  return true;
}

// Independent TCB checker for an LRA Farkas refutation certificate.
// Each row `k` encodes `sum_{v < numVars} hypCoeffs[k * numVars + v] * x_v <= hypRhs[k]`.
// Verifies that every weight `termWeights[t] > 0`, the weighted sum of every variable's
// coefficient cancels to `0` (within `tol`), and the weighted RHS sum is strictly `< -tol`.
// Soundness proof: `native/proofs/ModelScriptProofs/LraFarkas.lean` (`lra_farkas_sound`).
export function verifyLraFarkasCert(
  hypCoeffs: f64*,
  hypRhs: f64*,
  hypCount: i32,
  numVars: i32,
  termHyps: i32*,
  termWeights: f64*,
  termCount: i32,
  tol: f64,
  rhsOut: f64*
): bool {
  rhsOut[0] = 0.0;
  if (hypCount <= 0 || numVars <= 0 || termCount <= 0) return false;
  let eps: f64 = tol if tol > 0.0 else 1.0e-9;
  let coefSum = alloc((numVars * 8) as usize) as f64*;
  let v: i32 = 0;
  while (v < numVars) {
    coefSum[v] = 0.0;
    v += 1;
  }
  let rhsSum: f64 = 0.0;
  let t: i32 = 0;
  while (t < termCount) {
    let hid = termHyps[t];
    let w = termWeights[t];
    if (hid < 0 || hid >= hypCount || w <= 0.0) return false;
    let rowOff = hid * numVars;
    v = 0;
    while (v < numVars) {
      coefSum[v] = coefSum[v] + w * hypCoeffs[rowOff + v];
      v += 1;
    }
    rhsSum = rhsSum + w * hypRhs[hid];
    t += 1;
  }
  v = 0;
  while (v < numVars) {
    let c = coefSum[v];
    if (c < -eps || c > eps) return false;
    v += 1;
  }
  rhsOut[0] = rhsSum;
  return rhsSum < -eps;
}

function certKindName(kind: i32): String {
  if (kind == CERT_DIRECT) return String.fromCString("direct" as usize);
  if (kind == CERT_FARKAS) return String.fromCString("farkas" as usize);
  if (kind == CERT_INTERVAL) return String.fromCString("interval" as usize);
  if (kind == CERT_LRA) return String.fromCString("lra" as usize);
  if (kind == CERT_EUF) return String.fromCString("euf" as usize);
  if (kind == CERT_HORN) return String.fromCString("horn" as usize);
  return String.fromCString("none" as usize);
}

function writeCertJsonEscaped(b: ByteBuffer, sv: String): void {
  b.writeByte('"' as u8);
  let i: isize = 0;
  while (i < sv.len) {
    let ch = sv.data[i];
    if (ch == ('"' as u8)) b.writeString("\\\"" as u8*);
    else if (ch == ('\\' as u8)) b.writeString("\\\\" as u8*);
    else if (ch == ('\n' as u8)) b.writeString("\\n" as u8*);
    else if (ch == ('\r' as u8)) b.writeString("\\r" as u8*);
    else if (ch == ('\t' as u8)) b.writeString("\\t" as u8*);
    else b.writeByte(ch);
    i += 1;
  }
  b.writeByte('"' as u8);
}

function ivCmpOpName(op: i32): u8* {
  if (op == TK_GT) return "gt" as u8*;
  if (op == TK_GTE) return "gte" as u8*;
  if (op == TK_LT) return "lt" as u8*;
  if (op == TK_LTE) return "lte" as u8*;
  if (op == TK_NEQ) return "neq" as u8*;
  if (op == TK_EQEQ) return "eqeq" as u8*;
  return "" as u8*;
}

function isFiniteCertF64(v: f64): bool {
  return v == v && v > -1.0e15 && v < 1.0e15;
}

function writeCertF64(b: ByteBuffer, v: f64): void {
  if (!isFiniteCertF64(v)) {
    b.writeString("null" as u8*);
    return;
  }
  let iv = v as i64;
  let diff = v - (iv as f64);
  if (diff < 0.0) diff = -diff;
  if (diff < 1.0e-12) {
    b.writeDecimalI32(iv as i32);
    return;
  }
  let x = v;
  if (x < 0.0) {
    b.writeByte('-' as u8);
    x = -x;
  }
  let whole = x as i64;
  let frac = ((x - (whole as f64)) * 1000000.0 + 0.5) as i64;
  if (frac >= (1000000 as i64)) {
    whole = whole + (1 as i64);
    frac = frac - (1000000 as i64);
  }
  b.writeDecimalI32(whole as i32);
  b.writeByte('.' as u8);
  let digits = alloc(6 as usize) as u8*;
  let f = frac as i32;
  let di: i32 = 5;
  while (di >= 0) {
    digits[di] = (48 + (f % 10)) as u8;
    f = f / 10;
    di -= 1;
  }
  let last: i32 = 5;
  while (last > 0 && digits[last] == ('0' as u8)) last -= 1;
  let pi: i32 = 0;
  while (pi <= last) {
    b.writeByte(digits[pi]);
    pi += 1;
  }
}

export function emitCertsJson(): void {
  let b = new ByteBuffer(1024);
  b.writeByte('[' as u8);
  let cur = gCertsHead;
  let first = true;
  while (cur != null) {
    if (!first) b.writeByte(',' as u8);
    b.writeString("{\"fn\":" as u8*);
    writeCertJsonEscaped(b, cur.fnName);
    b.writeString(",\"file\":" as u8*);
    writeCertJsonEscaped(b, diagFilePathForId(cur.fileId));
    b.writeString(",\"line\":" as u8*);
    b.writeDecimalI32(cur.line);
    b.writeString(",\"kind\":" as u8*);
    writeCertJsonEscaped(b, certKindName(cur.kind));
    b.writeString(",\"goal\":" as u8*);
    writeCertJsonEscaped(b, cur.goalText);
    b.writeString(",\"verified\":" as u8*);
    b.writeString("true" as u8* if cur.verified else "false" as u8*);
    if (cur.kind == CERT_FARKAS) {
      b.writeString(",\"rhs\":" as u8*);
      b.writeDecimalI32(cur.farkasRhs);
      b.writeString(",\"terms\":[" as u8*);
      let ft = cur.farkasTerms;
      let fFirst = true;
      while (ft != null) {
        if (!fFirst) b.writeByte(',' as u8);
        b.writeString("{\"hyp\":" as u8*);
        b.writeDecimalI32(ft.hypId);
        b.writeString(",\"coeff\":" as u8*);
        b.writeDecimalI32(ft.coeff);
        b.writeByte('}' as u8);
        fFirst = false;
        ft = ft.next;
      }
      b.writeByte(']' as u8);
      if (cur.octHypCount > 0 && cur.octNumVars > 0) {
        b.writeString(",\"numVars\":" as u8*);
        b.writeDecimalI32(cur.octNumVars);
        b.writeString(",\"slack\":" as u8*);
        b.writeDecimalI32(cur.octSlack);
        b.writeString(",\"hyps\":[" as u8*);
        let hi: i32 = 0;
        while (hi < cur.octHypCount) {
          if (hi > 0) b.writeByte(',' as u8);
          b.writeString("{\"i\":" as u8*);
          b.writeDecimalI32(cur.octHypI[hi]);
          b.writeString(",\"j\":" as u8*);
          b.writeDecimalI32(cur.octHypJ[hi]);
          b.writeString(",\"c\":" as u8*);
          b.writeDecimalI32(cur.octHypC[hi]);
          b.writeByte('}' as u8);
          hi += 1;
        }
        b.writeByte(']' as u8);
      }
    } else if (cur.kind == CERT_INTERVAL && cur.ivOp != 0) {
      if (
        isFiniteCertF64(cur.ivLLo) && isFiniteCertF64(cur.ivLHi) &&
        isFiniteCertF64(cur.ivRLo) && isFiniteCertF64(cur.ivRHi)
      ) {
        b.writeString(",\"interval\":{\"op\":\"" as u8*);
        b.writeString(ivCmpOpName(cur.ivOp));
        b.writeString("\",\"lLo\":" as u8*);
        writeCertF64(b, cur.ivLLo);
        b.writeString(",\"lHi\":" as u8*);
        writeCertF64(b, cur.ivLHi);
        b.writeString(",\"rLo\":" as u8*);
        writeCertF64(b, cur.ivRLo);
        b.writeString(",\"rHi\":" as u8*);
        writeCertF64(b, cur.ivRHi);
        b.writeByte('}' as u8);
      }
    } else if (cur.kind == CERT_LRA) {
      let ld = cur.lraCert;
      if (ld != null) {
        b.writeString(",\"numVars\":" as u8*);
        b.writeDecimalI32(ld.numVars);
        b.writeString(",\"rhs\":" as u8*);
        b.writeDecimalI32(ld.rhsSum);
        b.writeString(",\"lraTerms\":[" as u8*);
        let ti: i32 = 0;
        while (ti < ld.termCount) {
          if (ti > 0) b.writeByte(',' as u8);
          b.writeString("{\"coeffs\":[" as u8*);
          let vi: i32 = 0;
          let rOff = ti * ld.numVars;
          while (vi < ld.numVars) {
            if (vi > 0) b.writeByte(',' as u8);
            b.writeDecimalI32(ld.coeffs[rOff + vi]);
            vi += 1;
          }
          b.writeString("],\"rhs\":" as u8*);
          b.writeDecimalI32(ld.rhs[ti]);
          b.writeString(",\"coeff\":" as u8*);
          b.writeDecimalI32(ld.weights[ti]);
          b.writeByte('}' as u8);
          ti += 1;
        }
        b.writeByte(']' as u8);
      }
    }
    b.writeByte('}' as u8);
    first = false;
    cur = cur.next;
  }
  b.writeString("]\n" as u8*);
  print(b.data as usize, b.len as usize);
}
