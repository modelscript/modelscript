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
export const CERT_LRAT: i32 = 7;
export const CERT_SOS_CHOLESKY: i32 = 8;
export const CERT_EGRAPH: i32 = 9;

// EUF derivation step rule IDs (matches ModelScriptProofs.EufCheck).
export const EUF_STEP_REFL: i32 = 0;
export const EUF_STEP_SYMM: i32 = 1;
export const EUF_STEP_TRANS: i32 = 2;
export const EUF_STEP_CONG: i32 = 3;
export const EUF_STEP_HYP: i32 = 4;

// EUF term node kinds.
export const EUF_TERM_VAR: i32 = 0;
export const EUF_TERM_APP: i32 = 1;

// E-graph expression node kinds (matches ModelScriptProofs.EgraphCheck).
export const EG_NODE_CONST: i32 = 0;
export const EG_NODE_VAR: i32 = 1;
export const EG_NODE_ADD: i32 = 2;
export const EG_NODE_SUB: i32 = 3;
export const EG_NODE_MUL: i32 = 4;
export const EG_NODE_NEG: i32 = 5;
export const EG_NODE_XOR: i32 = 6;
export const EG_NODE_AND: i32 = 7;
export const EG_NODE_OR: i32 = 8;
export const EG_NODE_SHL: i32 = 9;
export const EG_NODE_BITNOT: i32 = 10;

// E-graph rewrite rule IDs matching `passes/mir-opt/mir-egraph.ms` and `EgraphCheck.lean`.
export const CERT_EG_RULE_REFL: i32 = 0;
export const CERT_EG_RULE_ADD_ZERO_R: i32 = 1;
export const CERT_EG_RULE_ADD_ZERO_L: i32 = 2;
export const CERT_EG_RULE_SUB_ZERO: i32 = 3;
export const CERT_EG_RULE_SUB_SELF: i32 = 4;
export const CERT_EG_RULE_MUL_ONE_R: i32 = 5;
export const CERT_EG_RULE_MUL_ONE_L: i32 = 6;
export const CERT_EG_RULE_MUL_ZERO_R: i32 = 7;
export const CERT_EG_RULE_MUL_ZERO_L: i32 = 8;
export const CERT_EG_RULE_AND_ZERO: i32 = 10;
export const CERT_EG_RULE_OR_ZERO: i32 = 11;
export const CERT_EG_RULE_XOR_ZERO: i32 = 12;
export const CERT_EG_RULE_XOR_SELF: i32 = 13;
export const CERT_EG_RULE_AND_SELF: i32 = 14;
export const CERT_EG_RULE_OR_SELF: i32 = 15;
export const CERT_EG_RULE_SHL_ZERO: i32 = 16;
export const CERT_EG_RULE_AND_ALLONES: i32 = 18;
export const CERT_EG_RULE_MUL_POW2_SHL: i32 = 19;
export const CERT_EG_RULE_MUL_TWO_ADD: i32 = 20;
export const CERT_EG_RULE_CONST_FOLD: i32 = 23;
export const CERT_EG_RULE_COMM_CANON: i32 = 24;
export const CERT_EG_RULE_ASSOC_ADD: i32 = 25;
export const CERT_EG_RULE_ASSOC_MUL: i32 = 26;
export const CERT_EG_RULE_NEG_NEG: i32 = 27;
export const CERT_EG_RULE_NOT_NOT: i32 = 28;
export const CERT_EG_RULE_SYMM: i32 = 100;
export const CERT_EG_RULE_TRANS: i32 = 101;
export const CERT_EG_RULE_CONG_BIN: i32 = 102;
export const CERT_EG_RULE_CONG_UN: i32 = 103;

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

// LRAT (RUP unit-propagation) UNSAT certificate over DIMACS signed literals (+v / -v).
export class LratCertData {
  numVars: i32;
  clauseCount: i32;
  clauseIds: i32*;
  clauseOffsets: i32*;
  clauseLits: i32*;
  stepCount: i32;
  stepIds: i32*;
  stepLitOffsets: i32*;
  stepLits: i32*;
  stepHintOffsets: i32*;
  stepHints: i32*;

  constructor(
    numVars: i32,
    clauseCount: i32,
    clauseIds: i32*,
    clauseOffsets: i32*,
    clauseLits: i32*,
    stepCount: i32,
    stepIds: i32*,
    stepLitOffsets: i32*,
    stepLits: i32*,
    stepHintOffsets: i32*,
    stepHints: i32*
  ) {
    this.numVars = numVars;
    this.clauseCount = clauseCount;
    this.clauseIds = clauseIds;
    this.clauseOffsets = clauseOffsets;
    this.clauseLits = clauseLits;
    this.stepCount = stepCount;
    this.stepIds = stepIds;
    this.stepLitOffsets = stepLitOffsets;
    this.stepLits = stepLits;
    this.stepHintOffsets = stepHintOffsets;
    this.stepHints = stepHints;
  }
}

// EUF proof derivation certificate (refl / symm / trans / cong / hyp).
export class EufCertData {
  termCount: i32;
  termKind: i32*;
  termSym: i32*;
  termArgOffsets: i32*;
  termArgs: i32*;
  hypCount: i32;
  hypLhs: i32*;
  hypRhs: i32*;
  stepCount: i32;
  stepRule: i32*;
  stepA: i32*;
  stepB: i32*;
  stepP1: i32*;
  stepP2: i32*;
  stepCongOffsets: i32*;
  stepCongPrems: i32*;
  goalLhs: i32;
  goalRhs: i32;

  constructor(
    termCount: i32,
    termKind: i32*,
    termSym: i32*,
    termArgOffsets: i32*,
    termArgs: i32*,
    hypCount: i32,
    hypLhs: i32*,
    hypRhs: i32*,
    stepCount: i32,
    stepRule: i32*,
    stepA: i32*,
    stepB: i32*,
    stepP1: i32*,
    stepP2: i32*,
    stepCongOffsets: i32*,
    stepCongPrems: i32*,
    goalLhs: i32,
    goalRhs: i32
  ) {
    this.termCount = termCount;
    this.termKind = termKind;
    this.termSym = termSym;
    this.termArgOffsets = termArgOffsets;
    this.termArgs = termArgs;
    this.hypCount = hypCount;
    this.hypLhs = hypLhs;
    this.hypRhs = hypRhs;
    this.stepCount = stepCount;
    this.stepRule = stepRule;
    this.stepA = stepA;
    this.stepB = stepB;
    this.stepP1 = stepP1;
    this.stepP2 = stepP2;
    this.stepCongOffsets = stepCongOffsets;
    this.stepCongPrems = stepCongPrems;
    this.goalLhs = goalLhs;
    this.goalRhs = goalRhs;
  }
}

// Linear Horn clause (CHC) safety certificate with exact integer Farkas witnesses:
//   - initWeights[k * initCount + h] >= 0 proves Init(s) => I_k(s)
//   - stepWeights[k * (invCount + transCount) + h] >= 0 proves I(s) /\ Trans(s,s') => I_k(s')
//   - badWeights[h] >= 0 proves I(s) /\ Bad(s) => False
export class HornCertData {
  numVars: i32;
  initCount: i32;
  initCoeffs: i32*;
  initRhs: i32*;
  transCount: i32;
  transCoeffs: i32*;
  transRhs: i32*;
  badCount: i32;
  badCoeffs: i32*;
  badRhs: i32*;
  invCount: i32;
  invCoeffs: i32*;
  invRhs: i32*;
  initWeights: i32*;
  stepWeights: i32*;
  badWeights: i32*;

  constructor(
    numVars: i32,
    initCount: i32,
    initCoeffs: i32*,
    initRhs: i32*,
    transCount: i32,
    transCoeffs: i32*,
    transRhs: i32*,
    badCount: i32,
    badCoeffs: i32*,
    badRhs: i32*,
    invCount: i32,
    invCoeffs: i32*,
    invRhs: i32*,
    initWeights: i32*,
    stepWeights: i32*,
    badWeights: i32*
  ) {
    this.numVars = numVars;
    this.initCount = initCount;
    this.initCoeffs = initCoeffs;
    this.initRhs = initRhs;
    this.transCount = transCount;
    this.transCoeffs = transCoeffs;
    this.transRhs = transRhs;
    this.badCount = badCount;
    this.badCoeffs = badCoeffs;
    this.badRhs = badRhs;
    this.invCount = invCount;
    this.invCoeffs = invCoeffs;
    this.invRhs = invRhs;
    this.initWeights = initWeights;
    this.stepWeights = stepWeights;
    this.badWeights = badWeights;
  }
}

// Scaled integer Cholesky PSD certificate: `scaleDenom * Q = L * L^T` with `scaleDenom > 0`.
// Optional barrier polynomial identity: when `polyMonoCount > 0`, checks
//   `polyCoeffs[m] == sum_{prodMono[i*dim + j] == m} Q[i*dim + j]`.
export class SosCertData {
  dim: i32;
  scaleDenom: i64;
  qMat: i64*;
  lMat: i64*;
  polyMonoCount: i32;
  polyCoeffs: i64*;
  prodMono: i32*;

  constructor(
    dim: i32,
    scaleDenom: i64,
    qMat: i64*,
    lMat: i64*,
    polyMonoCount: i32,
    polyCoeffs: i64*,
    prodMono: i32*
  ) {
    this.dim = dim;
    this.scaleDenom = scaleDenom;
    this.qMat = qMat;
    this.lMat = lMat;
    this.polyMonoCount = polyMonoCount;
    this.polyCoeffs = polyCoeffs;
    this.prodMono = prodMono;
  }
}

// E-graph rewrite derivation certificate matching `passes/mir-opt/mir-egraph.ms` rule IDs.
export class EgraphCertData {
  exprCount: i32;
  exprKind: i32*;
  exprVal: i64*;
  exprL: i32*;
  exprR: i32*;
  stepCount: i32;
  stepRule: i32*;
  stepFrom: i32*;
  stepTo: i32*;
  stepP1: i32*;
  stepP2: i32*;
  goalFrom: i32;
  goalTo: i32;

  constructor(
    exprCount: i32,
    exprKind: i32*,
    exprVal: i64*,
    exprL: i32*,
    exprR: i32*,
    stepCount: i32,
    stepRule: i32*,
    stepFrom: i32*,
    stepTo: i32*,
    stepP1: i32*,
    stepP2: i32*,
    goalFrom: i32,
    goalTo: i32
  ) {
    this.exprCount = exprCount;
    this.exprKind = exprKind;
    this.exprVal = exprVal;
    this.exprL = exprL;
    this.exprR = exprR;
    this.stepCount = stepCount;
    this.stepRule = stepRule;
    this.stepFrom = stepFrom;
    this.stepTo = stepTo;
    this.stepP1 = stepP1;
    this.stepP2 = stepP2;
    this.goalFrom = goalFrom;
    this.goalTo = goalTo;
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
  lratCert: LratCertData?;
  eufCert: EufCertData?;
  hornCert: HornCertData?;
  sosCert: SosCertData?;
  egraphCert: EgraphCertData?;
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
    this.lratCert = null;
    this.eufCert = null;
    this.hornCert = null;
    this.sosCert = null;
    this.egraphCert = null;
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
  unsafe { rhsOut[0] = 0; }
  if (hypCount <= 0 || numVars <= 0 || terms == null) return false;
  let dim = numVars * 2;
  unsafe { let coef = alloc((dim * 4) as usize) as i32*;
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
  return rhsSum < tightenSlack; }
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
  unsafe { let colSum = alloc((d.numVars as usize) * 8) as i64*;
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
  d.rhsSum = rhsSum as i32; }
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
  unsafe { rhsOut[0] = 0.0; }
  if (hypCount <= 0 || numVars <= 0 || termCount <= 0) return false;
  let eps: f64 = tol if tol > 0.0 else 1.0e-9;
  unsafe { let coefSum = alloc((numVars * 8) as usize) as f64*;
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
  return rhsSum < -eps; }
}

// ─── Independent TCB Checkers for Wave 4D Certificate Kinds ──────────────────

function absLitI32(lit: i32): i32 {
  return -lit if lit < 0 else lit;
}

// Independent TCB checker for an LRAT (RUP unit-propagation) UNSAT certificate.
// Active clauses are stored in a flat table indexed by slot; IDs are matched linearly
// within a bounded capacity for zero external dependencies and Stage-0 compatibility.
export function verifyLratCert(d: LratCertData): bool {
  if (d.numVars <= 0 || d.clauseCount <= 0 || d.stepCount <= 0) return false;
  let totalCap = d.clauseCount + d.stepCount;
  unsafe {
    let actId = alloc((totalCap * 4) as usize) as i32*;
    let actOff = alloc((totalCap * 4) as usize) as i32*;
    let actLen = alloc((totalCap * 4) as usize) as i32*;
    let actIsStep = alloc((totalCap * 4) as usize) as i32*;
    let actCount: i32 = 0;

    let ci: i32 = 0;
    while (ci < d.clauseCount) {
      let s0 = d.clauseOffsets[ci];
      let s1 = d.clauseOffsets[ci + 1];
      if (s0 < 0 || s1 < s0) return false;
      let li = s0;
      while (li < s1) {
        let v = absLitI32(d.clauseLits[li]);
        if (v <= 0 || v > d.numVars) return false;
        li += 1;
      }
      actId[actCount] = d.clauseIds[ci];
      actOff[actCount] = s0;
      actLen[actCount] = s1 - s0;
      actIsStep[actCount] = 0;
      actCount += 1;
      ci += 1;
    }

    let assign = alloc(((d.numVars + 1) * 4) as usize) as i32*;
    let trail = alloc(((d.numVars + 2) * 4) as usize) as i32*;
    let vi: i32 = 0;
    while (vi <= d.numVars) {
      assign[vi] = 0;
      vi += 1;
    }

    let derivedEmpty = false;
    let si: i32 = 0;
    while (si < d.stepCount) {
      let c0 = d.stepLitOffsets[si];
      let c1 = d.stepLitOffsets[si + 1];
      let h0 = d.stepHintOffsets[si];
      let h1 = d.stepHintOffsets[si + 1];
      if (c0 < 0 || c1 < c0 || h0 < 0 || h1 <= h0) return false;

      let trailLen: i32 = 0;
      let li = c0;
      while (li < c1) {
        let lit = d.stepLits[li];
        let v = absLitI32(lit);
        if (v <= 0 || v > d.numVars) return false;
        let negSign: i32 = -1 if lit > 0 else 1;
        if (assign[v] == 0) {
          assign[v] = negSign;
          trail[trailLen] = v;
          trailLen += 1;
        } else if (assign[v] != negSign) {
          // Candidate clause is tautological.
          return false;
        }
        li += 1;
      }

      let conflict = false;
      let hi = h0;
      while (hi < h1) {
        let hid = d.stepHints[hi];
        let slot: i32 = -1;
        let k: i32 = actCount - 1;
        while (k >= 0) {
          if (actId[k] == hid) {
            slot = k;
            break;
          }
          k -= 1;
        }
        if (slot < 0) return false;
        let lBase = d.stepLits if actIsStep[slot] != 0 else d.clauseLits;
        let off = actOff[slot];
        let clen = actLen[slot];
        let unassCount: i32 = 0;
        let unitLit: i32 = 0;
        let j: i32 = 0;
        while (j < clen) {
          let lit = lBase[off + j];
          let v = absLitI32(lit);
          let needSign: i32 = 1 if lit > 0 else -1;
          let curVal = assign[v];
          if (curVal == needSign) {
            // Clause already satisfied — invalid RUP hint.
            return false;
          }
          if (curVal == 0) {
            if (unassCount == 0) {
              unitLit = lit;
              unassCount = 1;
            } else if (unitLit != lit) {
              unassCount = 2;
              break;
            }
          }
          j += 1;
        }
        if (unassCount == 0) {
          conflict = true;
          break;
        }
        if (unassCount == 1) {
          let uv = absLitI32(unitLit);
          let usign: i32 = 1 if unitLit > 0 else -1;
          if (assign[uv] == 0) {
            assign[uv] = usign;
            trail[trailLen] = uv;
            trailLen += 1;
          }
        } else {
          return false;
        }
        hi += 1;
      }

      let ti: i32 = 0;
      while (ti < trailLen) {
        assign[trail[ti]] = 0;
        ti += 1;
      }
      if (!conflict) return false;

      if (c0 == c1) {
        derivedEmpty = true;
        break;
      }
      actId[actCount] = d.stepIds[si];
      actOff[actCount] = c0;
      actLen[actCount] = c1 - c0;
      actIsStep[actCount] = 1;
      actCount += 1;
      si += 1;
    }
    return derivedEmpty;
  }
}

// Independent TCB checker for an EUF proof derivation certificate.
// Validates refl / symm / trans / cong / hyp steps with strictly backward premise indices.
export function verifyEufCert(d: EufCertData): bool {
  if (d.termCount <= 0 || d.stepCount <= 0) return false;
  if (d.goalLhs < 0 || d.goalLhs >= d.termCount || d.goalRhs < 0 || d.goalRhs >= d.termCount) return false;
  unsafe {
    let t: i32 = 0;
    while (t < d.termCount) {
      let tk = d.termKind[t];
      if (tk != EUF_TERM_VAR && tk != EUF_TERM_APP) return false;
      let a0 = d.termArgOffsets[t];
      let a1 = d.termArgOffsets[t + 1];
      if (a0 < 0 || a1 < a0) return false;
      let ai = a0;
      while (ai < a1) {
        let ch = d.termArgs[ai];
        if (ch < 0 || ch >= d.termCount) return false;
        ai += 1;
      }
      t += 1;
    }

    let s: i32 = 0;
    let foundGoal = false;
    while (s < d.stepCount) {
      let rl = d.stepRule[s];
      let sa = d.stepA[s];
      let sb = d.stepB[s];
      if (sa < 0 || sa >= d.termCount || sb < 0 || sb >= d.termCount) return false;
      if (rl == EUF_STEP_REFL) {
        if (sa != sb) return false;
      } else if (rl == EUF_STEP_SYMM) {
        let p1 = d.stepP1[s];
        if (p1 < 0 || p1 >= s) return false;
        if (d.stepA[p1] != sb || d.stepB[p1] != sa) return false;
      } else if (rl == EUF_STEP_TRANS) {
        let p1 = d.stepP1[s];
        let p2 = d.stepP2[s];
        if (p1 < 0 || p1 >= s || p2 < 0 || p2 >= s) return false;
        if (d.stepA[p1] != sa || d.stepB[p1] != d.stepA[p2] || d.stepB[p2] != sb) return false;
      } else if (rl == EUF_STEP_CONG) {
        if (d.termKind[sa] != EUF_TERM_APP || d.termKind[sb] != EUF_TERM_APP) return false;
        if (d.termSym[sa] != d.termSym[sb]) return false;
        let la0 = d.termArgOffsets[sa];
        let la1 = d.termArgOffsets[sa + 1];
        let lb0 = d.termArgOffsets[sb];
        let lb1 = d.termArgOffsets[sb + 1];
        let arity = la1 - la0;
        if (arity != (lb1 - lb0)) return false;
        let cp0 = d.stepCongOffsets[s];
        let cp1 = d.stepCongOffsets[s + 1];
        if ((cp1 - cp0) != arity) return false;
        let k: i32 = 0;
        while (k < arity) {
          let pr = d.stepCongPrems[cp0 + k];
          if (pr < 0 || pr >= s) return false;
          if (d.stepA[pr] != d.termArgs[la0 + k] || d.stepB[pr] != d.termArgs[lb0 + k]) return false;
          k += 1;
        }
      } else if (rl == EUF_STEP_HYP) {
        let hid = d.stepP1[s];
        if (hid < 0 || hid >= d.hypCount) return false;
        if (d.hypLhs[hid] != sa || d.hypRhs[hid] != sb) return false;
      } else {
        return false;
      }
      if (sa == d.goalLhs && sb == d.goalRhs) foundGoal = true;
      s += 1;
    }
    return foundGoal;
  }
}

function checkFarkasImpliesRow(
  dim: i32,
  hypsCoeffs: i32*,
  hypsRhs: i32*,
  hypCount: i32,
  weights: i32*,
  targetCoeffs: i32*,
  targetRhs: i32
): bool {
  unsafe {
    let colSum = alloc((dim * 8) as usize) as i64*;
    let c: i32 = 0;
    while (c < dim) {
      colSum[c] = 0 as i64;
      c += 1;
    }
    let rhsSum: i64 = 0 as i64;
    let h: i32 = 0;
    while (h < hypCount) {
      let w = weights[h];
      if (w < 0) return false;
      let w64 = w as i64;
      let rOff = h * dim;
      c = 0;
      while (c < dim) {
        colSum[c] = colSum[c] + w64 * (hypsCoeffs[rOff + c] as i64);
        c += 1;
      }
      rhsSum = rhsSum + w64 * (hypsRhs[h] as i64);
      h += 1;
    }
    c = 0;
    while (c < dim) {
      if (colSum[c] != (targetCoeffs[c] as i64)) return false;
      c += 1;
    }
    return rhsSum <= (targetRhs as i64);
  }
}

// Independent exact-integer TCB verifier for a linear Horn clause (CHC) safety certificate.
// Checks initiation (Init => I), consecution (I /\ Trans => I'), and safety (I /\ Bad => False).
export function verifyHornFarkasCert(d: HornCertData): bool {
  if (d.numVars <= 0 || d.invCount <= 0 || d.badCount <= 0) return false;
  let n = d.numVars;
  let dim2 = n * 2;
  unsafe {
    // 1. Initiation: Init(s) => I_k(s)
    let k: i32 = 0;
    while (k < d.invCount) {
      let wPtr = ((d.initWeights as usize) + ((k * d.initCount * 4) as usize)) as i32*;
      let tPtr = ((d.invCoeffs as usize) + ((k * n * 4) as usize)) as i32*;
      if (!checkFarkasImpliesRow(n, d.initCoeffs, d.initRhs, d.initCount, wPtr, tPtr, d.invRhs[k])) {
        return false;
      }
      k += 1;
    }

    // 2. Consecution: I(s) /\ Trans(s, s') => I_k(s')
    let stepHypCount = d.invCount + d.transCount;
    let stepCoeffs = alloc((stepHypCount * dim2 * 4) as usize) as i32*;
    let stepRhs = alloc((stepHypCount * 4) as usize) as i32*;
    let i: i32 = 0;
    while (i < d.invCount) {
      let dstOff = i * dim2;
      let srcOff = i * n;
      let c: i32 = 0;
      while (c < n) {
        stepCoeffs[dstOff + c] = d.invCoeffs[srcOff + c];
        stepCoeffs[dstOff + n + c] = 0;
        c += 1;
      }
      stepRhs[i] = d.invRhs[i];
      i += 1;
    }
    i = 0;
    while (i < d.transCount) {
      let dstOff = (d.invCount + i) * dim2;
      let srcOff = i * dim2;
      let c: i32 = 0;
      while (c < dim2) {
        stepCoeffs[dstOff + c] = d.transCoeffs[srcOff + c];
        c += 1;
      }
      stepRhs[d.invCount + i] = d.transRhs[i];
      i += 1;
    }
    let target2 = alloc((dim2 * 4) as usize) as i32*;
    k = 0;
    while (k < d.invCount) {
      let c: i32 = 0;
      while (c < n) {
        target2[c] = 0;
        target2[n + c] = d.invCoeffs[k * n + c];
        c += 1;
      }
      let wPtr = ((d.stepWeights as usize) + ((k * stepHypCount * 4) as usize)) as i32*;
      if (!checkFarkasImpliesRow(dim2, stepCoeffs, stepRhs, stepHypCount, wPtr, target2, d.invRhs[k])) {
        return false;
      }
      k += 1;
    }

    // 3. Safety: I(s) /\ Bad(s) => False (zero coeffs, RHS <= -1)
    let safeHypCount = d.invCount + d.badCount;
    let safeCoeffs = alloc((safeHypCount * n * 4) as usize) as i32*;
    let safeRhs = alloc((safeHypCount * 4) as usize) as i32*;
    i = 0;
    while (i < d.invCount) {
      let off = i * n;
      let c: i32 = 0;
      while (c < n) {
        safeCoeffs[off + c] = d.invCoeffs[off + c];
        c += 1;
      }
      safeRhs[i] = d.invRhs[i];
      i += 1;
    }
    i = 0;
    while (i < d.badCount) {
      let dstOff = (d.invCount + i) * n;
      let srcOff = i * n;
      let c: i32 = 0;
      while (c < n) {
        safeCoeffs[dstOff + c] = d.badCoeffs[srcOff + c];
        c += 1;
      }
      safeRhs[d.invCount + i] = d.badRhs[i];
      i += 1;
    }
    let zeroTarget = alloc((n * 4) as usize) as i32*;
    let z: i32 = 0;
    while (z < n) {
      zeroTarget[z] = 0;
      z += 1;
    }
    if (!checkFarkasImpliesRow(n, safeCoeffs, safeRhs, safeHypCount, d.badWeights, zeroTarget, -1)) {
      return false;
    }
  }
  return true;
}

// Independent exact-integer TCB verifier for a scaled Cholesky PSD certificate (`d * Q = L * L^T`).
// Also verifies the Gram barrier polynomial coefficient identity when `polyMonoCount > 0`.
export function verifySosCholeskyCert(d: SosCertData): bool {
  if (d.dim <= 0 || d.scaleDenom <= (0 as i64)) return false;
  let n = d.dim;
  unsafe {
    let i: i32 = 0;
    while (i < n) {
      let j: i32 = 0;
      while (j < n) {
        // Symmetry of Q
        if (d.qMat[i * n + j] != d.qMat[j * n + i]) return false;
        // Lower-triangularity of L
        if (j > i && d.lMat[i * n + j] != (0 as i64)) return false;
        // Exact scaled factorization: scaleDenom * Q[i,j] == sum_k L[i,k] * L[j,k]
        let sum: i64 = 0 as i64;
        let k: i32 = 0;
        while (k < n) {
          sum = sum + d.lMat[i * n + k] * d.lMat[j * n + k];
          k += 1;
        }
        if (d.scaleDenom * d.qMat[i * n + j] != sum) return false;
        j += 1;
      }
      i += 1;
    }
    if (d.polyMonoCount > 0) {
      let acc = alloc((d.polyMonoCount * 8) as usize) as i64*;
      let m: i32 = 0;
      while (m < d.polyMonoCount) {
        acc[m] = 0 as i64;
        m += 1;
      }
      i = 0;
      while (i < n) {
        let j: i32 = 0;
        while (j < n) {
          let pm = d.prodMono[i * n + j];
          if (pm < 0 || pm >= d.polyMonoCount) return false;
          acc[pm] = acc[pm] + d.qMat[i * n + j];
          j += 1;
        }
        i += 1;
      }
      m = 0;
      while (m < d.polyMonoCount) {
        if (acc[m] != d.polyCoeffs[m]) return false;
        m += 1;
      }
    }
  }
  return true;
}

function egNodeIsConstVal(d: EgraphCertData, idx: i32, val32: i32): bool {
  if (idx < 0 || idx >= d.exprCount) return false;
  unsafe {
    if (d.exprKind[idx] != EG_NODE_CONST) return false;
    return (d.exprVal[idx] as i32) == val32;
  }
}

function egNodesStructEq(d: EgraphCertData, a: i32, b: i32, depth: i32): bool {
  if (a == b) return true;
  if (depth > 32 || a < 0 || b < 0 || a >= d.exprCount || b >= d.exprCount) return false;
  unsafe {
    let ka = d.exprKind[a];
    if (ka != d.exprKind[b]) return false;
    if (ka == EG_NODE_CONST || ka == EG_NODE_VAR) {
      return d.exprVal[a] == d.exprVal[b];
    }
    if (ka == EG_NODE_NEG || ka == EG_NODE_BITNOT) {
      return egNodesStructEq(d, d.exprL[a], d.exprL[b], depth + 1);
    }
    return egNodesStructEq(d, d.exprL[a], d.exprL[b], depth + 1) &&
           egNodesStructEq(d, d.exprR[a], d.exprR[b], depth + 1);
  }
}

function egEvalConst32(d: EgraphCertData, idx: i32, outVal: i32*, depth: i32): bool {
  if (depth > 32 || idx < 0 || idx >= d.exprCount) return false;
  unsafe {
    let k = d.exprKind[idx];
    if (k == EG_NODE_CONST) {
      outVal[0] = d.exprVal[idx] as i32;
      return true;
    }
    if (k == EG_NODE_VAR) return false;
    let lv: i32 = 0;
    let rv: i32 = 0;
    let lBuf = alloc(4 as usize) as i32*;
    if (!egEvalConst32(d, d.exprL[idx], lBuf, depth + 1)) return false;
    lv = lBuf[0];
    if (k == EG_NODE_NEG) {
      outVal[0] = -lv;
      return true;
    }
    if (k == EG_NODE_BITNOT) {
      outVal[0] = ~lv;
      return true;
    }
    let rBuf = alloc(4 as usize) as i32*;
    if (!egEvalConst32(d, d.exprR[idx], rBuf, depth + 1)) return false;
    rv = rBuf[0];
    if (k == EG_NODE_ADD) outVal[0] = lv + rv;
    else if (k == EG_NODE_SUB) outVal[0] = lv - rv;
    else if (k == EG_NODE_MUL) outVal[0] = lv * rv;
    else if (k == EG_NODE_XOR) outVal[0] = lv ^ rv;
    else if (k == EG_NODE_AND) outVal[0] = lv & rv;
    else if (k == EG_NODE_OR) outVal[0] = lv | rv;
    else if (k == EG_NODE_SHL) outVal[0] = lv << (rv & 31);
    else return false;
    return true;
  }
}

// Independent TCB checker for an E-graph rewrite derivation matching `mir-egraph.ms` rule IDs.
export function verifyEgraphCert(d: EgraphCertData): bool {
  if (d.exprCount <= 0 || d.stepCount <= 0) return false;
  if (d.goalFrom < 0 || d.goalFrom >= d.exprCount || d.goalTo < 0 || d.goalTo >= d.exprCount) return false;
  unsafe {
    let foundGoal = false;
    let s: i32 = 0;
    while (s < d.stepCount) {
      let rl = d.stepRule[s];
      let a = d.stepFrom[s];
      let b = d.stepTo[s];
      if (a < 0 || a >= d.exprCount || b < 0 || b >= d.exprCount) return false;
      let ka = d.exprKind[a];
      let kb = d.exprKind[b];
      let al = d.exprL[a];
      let ar = d.exprR[a];
      let bl = d.exprL[b];
      let br = d.exprR[b];
      let ok = false;

      if (rl == CERT_EG_RULE_REFL) {
        ok = egNodesStructEq(d, a, b, 0);
      } else if (rl == CERT_EG_RULE_ADD_ZERO_R) {
        ok = ka == EG_NODE_ADD && egNodeIsConstVal(d, ar, 0) && egNodesStructEq(d, al, b, 0);
      } else if (rl == CERT_EG_RULE_ADD_ZERO_L) {
        ok = ka == EG_NODE_ADD && egNodeIsConstVal(d, al, 0) && egNodesStructEq(d, ar, b, 0);
      } else if (rl == CERT_EG_RULE_SUB_ZERO) {
        ok = ka == EG_NODE_SUB && egNodeIsConstVal(d, ar, 0) && egNodesStructEq(d, al, b, 0);
      } else if (rl == CERT_EG_RULE_SUB_SELF) {
        ok = ka == EG_NODE_SUB && egNodesStructEq(d, al, ar, 0) && egNodeIsConstVal(d, b, 0);
      } else if (rl == CERT_EG_RULE_MUL_ONE_R) {
        ok = ka == EG_NODE_MUL && egNodeIsConstVal(d, ar, 1) && egNodesStructEq(d, al, b, 0);
      } else if (rl == CERT_EG_RULE_MUL_ONE_L) {
        ok = ka == EG_NODE_MUL && egNodeIsConstVal(d, al, 1) && egNodesStructEq(d, ar, b, 0);
      } else if (rl == CERT_EG_RULE_MUL_ZERO_R) {
        ok = ka == EG_NODE_MUL && egNodeIsConstVal(d, ar, 0) && egNodeIsConstVal(d, b, 0);
      } else if (rl == CERT_EG_RULE_MUL_ZERO_L) {
        ok = ka == EG_NODE_MUL && egNodeIsConstVal(d, al, 0) && egNodeIsConstVal(d, b, 0);
      } else if (rl == CERT_EG_RULE_AND_ZERO) {
        ok = ka == EG_NODE_AND && (egNodeIsConstVal(d, al, 0) || egNodeIsConstVal(d, ar, 0)) && egNodeIsConstVal(d, b, 0);
      } else if (rl == CERT_EG_RULE_OR_ZERO) {
        ok = ka == EG_NODE_OR && (
          (egNodeIsConstVal(d, ar, 0) && egNodesStructEq(d, al, b, 0)) ||
          (egNodeIsConstVal(d, al, 0) && egNodesStructEq(d, ar, b, 0))
        );
      } else if (rl == CERT_EG_RULE_XOR_ZERO) {
        ok = ka == EG_NODE_XOR && (
          (egNodeIsConstVal(d, ar, 0) && egNodesStructEq(d, al, b, 0)) ||
          (egNodeIsConstVal(d, al, 0) && egNodesStructEq(d, ar, b, 0))
        );
      } else if (rl == CERT_EG_RULE_XOR_SELF) {
        ok = ka == EG_NODE_XOR && egNodesStructEq(d, al, ar, 0) && egNodeIsConstVal(d, b, 0);
      } else if (rl == CERT_EG_RULE_AND_SELF) {
        ok = ka == EG_NODE_AND && egNodesStructEq(d, al, ar, 0) && egNodesStructEq(d, al, b, 0);
      } else if (rl == CERT_EG_RULE_OR_SELF) {
        ok = ka == EG_NODE_OR && egNodesStructEq(d, al, ar, 0) && egNodesStructEq(d, al, b, 0);
      } else if (rl == CERT_EG_RULE_SHL_ZERO) {
        ok = ka == EG_NODE_SHL && egNodeIsConstVal(d, ar, 0) && egNodesStructEq(d, al, b, 0);
      } else if (rl == CERT_EG_RULE_AND_ALLONES) {
        ok = ka == EG_NODE_AND && (
          (egNodeIsConstVal(d, ar, -1) && egNodesStructEq(d, al, b, 0)) ||
          (egNodeIsConstVal(d, al, -1) && egNodesStructEq(d, ar, b, 0))
        );
      } else if (rl == CERT_EG_RULE_MUL_POW2_SHL) {
        if (ka == EG_NODE_MUL && kb == EG_NODE_SHL && ar >= 0 && br >= 0 &&
            d.exprKind[ar] == EG_NODE_CONST && d.exprKind[br] == EG_NODE_CONST &&
            egNodesStructEq(d, al, bl, 0)) {
          let shiftK = d.exprVal[br] as i32;
          let mulC = d.exprVal[ar] as i32;
          ok = shiftK >= 0 && shiftK < 32 && mulC == (1 << shiftK);
        }
      } else if (rl == CERT_EG_RULE_MUL_TWO_ADD) {
        ok = ka == EG_NODE_MUL && kb == EG_NODE_ADD && (
          (egNodeIsConstVal(d, ar, 2) && egNodesStructEq(d, al, bl, 0) && egNodesStructEq(d, al, br, 0)) ||
          (egNodeIsConstVal(d, al, 2) && egNodesStructEq(d, ar, bl, 0) && egNodesStructEq(d, ar, br, 0))
        );
      } else if (rl == CERT_EG_RULE_CONST_FOLD) {
        if (kb == EG_NODE_CONST) {
          let outBuf = alloc(4 as usize) as i32*;
          if (egEvalConst32(d, a, outBuf, 0)) {
            ok = outBuf[0] == (d.exprVal[b] as i32);
          }
        }
      } else if (rl == CERT_EG_RULE_COMM_CANON) {
        ok = ka == kb &&
             (ka == EG_NODE_ADD || ka == EG_NODE_MUL || ka == EG_NODE_XOR || ka == EG_NODE_AND || ka == EG_NODE_OR) &&
             egNodesStructEq(d, al, br, 0) && egNodesStructEq(d, ar, bl, 0);
      } else if (rl == CERT_EG_RULE_ASSOC_ADD) {
        ok = ka == EG_NODE_ADD && kb == EG_NODE_ADD &&
             al >= 0 && br >= 0 &&
             d.exprKind[al] == EG_NODE_ADD && d.exprKind[br] == EG_NODE_ADD &&
             egNodesStructEq(d, d.exprL[al], bl, 0) &&
             egNodesStructEq(d, d.exprR[al], d.exprL[br], 0) &&
             egNodesStructEq(d, ar, d.exprR[br], 0);
      } else if (rl == CERT_EG_RULE_ASSOC_MUL) {
        ok = ka == EG_NODE_MUL && kb == EG_NODE_MUL &&
             al >= 0 && br >= 0 &&
             d.exprKind[al] == EG_NODE_MUL && d.exprKind[br] == EG_NODE_MUL &&
             egNodesStructEq(d, d.exprL[al], bl, 0) &&
             egNodesStructEq(d, d.exprR[al], d.exprL[br], 0) &&
             egNodesStructEq(d, ar, d.exprR[br], 0);
      } else if (rl == CERT_EG_RULE_NEG_NEG) {
        ok = ka == EG_NODE_NEG && al >= 0 && d.exprKind[al] == EG_NODE_NEG &&
             egNodesStructEq(d, d.exprL[al], b, 0);
      } else if (rl == CERT_EG_RULE_NOT_NOT) {
        ok = ka == EG_NODE_BITNOT && al >= 0 && d.exprKind[al] == EG_NODE_BITNOT &&
             egNodesStructEq(d, d.exprL[al], b, 0);
      } else if (rl == CERT_EG_RULE_SYMM) {
        let p1 = d.stepP1[s];
        ok = p1 >= 0 && p1 < s && d.stepFrom[p1] == b && d.stepTo[p1] == a;
      } else if (rl == CERT_EG_RULE_TRANS) {
        let p1 = d.stepP1[s];
        let p2 = d.stepP2[s];
        ok = p1 >= 0 && p1 < s && p2 >= 0 && p2 < s &&
             d.stepFrom[p1] == a && d.stepTo[p1] == d.stepFrom[p2] && d.stepTo[p2] == b;
      } else if (rl == CERT_EG_RULE_CONG_BIN) {
        let p1 = d.stepP1[s];
        let p2 = d.stepP2[s];
        ok = ka == kb && p1 >= 0 && p1 < s && p2 >= 0 && p2 < s &&
             (ka == EG_NODE_ADD || ka == EG_NODE_SUB || ka == EG_NODE_MUL ||
              ka == EG_NODE_XOR || ka == EG_NODE_AND || ka == EG_NODE_OR || ka == EG_NODE_SHL) &&
             d.stepFrom[p1] == al && d.stepTo[p1] == bl &&
             d.stepFrom[p2] == ar && d.stepTo[p2] == br;
      } else if (rl == CERT_EG_RULE_CONG_UN) {
        let p1 = d.stepP1[s];
        ok = ka == kb && p1 >= 0 && p1 < s &&
             (ka == EG_NODE_NEG || ka == EG_NODE_BITNOT) &&
             d.stepFrom[p1] == al && d.stepTo[p1] == bl;
      }
      if (!ok) return false;
      if (a == d.goalFrom && b == d.goalTo) foundGoal = true;
      s += 1;
    }
    return foundGoal;
  }
}

export function verifyProofCert(c: ProofCert): bool {
  if (c.kind == CERT_FARKAS) {
    if (c.octHypCount <= 0 || c.octNumVars <= 0 || c.farkasTerms == null) return false;
    unsafe {
      let rhsBuf = alloc(4 as usize) as i32*;
      return verifyOctFarkasCert(
        c.octHypI, c.octHypJ, c.octHypC, c.octHypCount, c.octNumVars, c.farkasTerms, c.octSlack, rhsBuf
      );
    }
  }
  if (c.kind == CERT_INTERVAL) {
    let li = new Interval(c.ivLLo, c.ivLHi);
    let ri = new Interval(c.ivRLo, c.ivRHi);
    return verifyIntervalCmpCert(c.ivOp, li, ri);
  }
  if (c.kind == CERT_LRA) {
    let ld = c.lraCert;
    if (ld == null) return false;
    return verifyLraIntFarkasCert(ld);
  }
  if (c.kind == CERT_LRAT) {
    let rd = c.lratCert;
    if (rd == null) return false;
    return verifyLratCert(rd);
  }
  if (c.kind == CERT_EUF) {
    let ed = c.eufCert;
    if (ed == null) return false;
    return verifyEufCert(ed);
  }
  if (c.kind == CERT_HORN) {
    let hd = c.hornCert;
    if (hd == null) return false;
    return verifyHornFarkasCert(hd);
  }
  if (c.kind == CERT_SOS_CHOLESKY) {
    let sd = c.sosCert;
    if (sd == null) return false;
    return verifySosCholeskyCert(sd);
  }
  if (c.kind == CERT_EGRAPH) {
    let gd = c.egraphCert;
    if (gd == null) return false;
    return verifyEgraphCert(gd);
  }
  return c.verified;
}

export function getProofCertsHead(): ProofCert? {
  return gCertsHead;
}

export function certKindName(kind: i32): String {
  if (kind == CERT_DIRECT) return String.fromCString("direct" as usize);
  if (kind == CERT_FARKAS) return String.fromCString("farkas" as usize);
  if (kind == CERT_INTERVAL) return String.fromCString("interval" as usize);
  if (kind == CERT_LRA) return String.fromCString("lra" as usize);
  if (kind == CERT_EUF) return String.fromCString("euf" as usize);
  if (kind == CERT_HORN) return String.fromCString("horn" as usize);
  if (kind == CERT_LRAT) return String.fromCString("lrat" as usize);
  if (kind == CERT_SOS_CHOLESKY) return String.fromCString("sos" as usize);
  if (kind == CERT_EGRAPH) return String.fromCString("egraph" as usize);
  return String.fromCString("none" as usize);
}

function writeCertJsonEscaped(b: ByteBuffer, sv: String): void {
  b.writeByte('"' as u8);
  let i: isize = 0;
  while (i < sv.len) {
    unsafe { let ch = sv.data[i];
    if (ch == ('"' as u8)) b.writeString("\\\"" as u8*);
    else if (ch == ('\\' as u8)) b.writeString("\\\\" as u8*);
    else if (ch == ('\n' as u8)) b.writeString("\\n" as u8*);
    else if (ch == ('\r' as u8)) b.writeString("\\r" as u8*);
    else if (ch == ('\t' as u8)) b.writeString("\\t" as u8*);
    else b.writeByte(ch); }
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
  unsafe { let digits = alloc(6 as usize) as u8*;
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
  } }
}

function writeDecimalI64(b: ByteBuffer, v: i64): void {
  if (v == (0 as i64)) {
    b.writeByte('0' as u8);
    return;
  }
  let x = v;
  if (x < (0 as i64)) {
    b.writeByte('-' as u8);
    // Avoid overflow on INT64_MIN
    if (x == ((0x8000000000000000 as u64) as i64)) {
      b.writeString("9223372036854775808" as u8*);
      return;
    }
    x = -x;
  }
  unsafe {
    let digits = alloc(24 as usize) as u8*;
    let n: i32 = 0;
    while (x > (0 as i64)) {
      digits[n] = (48 + ((x % (10 as i64)) as i32)) as u8;
      x = x / (10 as i64);
      n += 1;
    }
    let i: i32 = n - 1;
    while (i >= 0) {
      b.writeByte(digits[i]);
      i -= 1;
    }
  }
}

function writeI32ArrayJson(b: ByteBuffer, arr: i32*, count: i32): void {
  b.writeByte('[' as u8);
  let i: i32 = 0;
  while (i < count) {
    if (i > 0) b.writeByte(',' as u8);
    unsafe { b.writeDecimalI32(arr[i]); }
    i += 1;
  }
  b.writeByte(']' as u8);
}

function writeI64ArrayJson(b: ByteBuffer, arr: i64*, count: i32): void {
  b.writeByte('[' as u8);
  let i: i32 = 0;
  while (i < count) {
    if (i > 0) b.writeByte(',' as u8);
    unsafe { writeDecimalI64(b, arr[i]); }
    i += 1;
  }
  b.writeByte(']' as u8);
}

export function writeCertPayloadJson(b: ByteBuffer, cur: ProofCert): void {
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
        unsafe { b.writeDecimalI32(cur.octHypI[hi]); }
        b.writeString(",\"j\":" as u8*);
        unsafe { b.writeDecimalI32(cur.octHypJ[hi]); }
        b.writeString(",\"c\":" as u8*);
        unsafe { b.writeDecimalI32(cur.octHypC[hi]); }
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
          unsafe { b.writeDecimalI32(ld.coeffs[rOff + vi]); }
          vi += 1;
        }
        b.writeString("],\"rhs\":" as u8*);
        unsafe { b.writeDecimalI32(ld.rhs[ti]); }
        b.writeString(",\"coeff\":" as u8*);
        unsafe { b.writeDecimalI32(ld.weights[ti]); }
        b.writeByte('}' as u8);
        ti += 1;
      }
      b.writeByte(']' as u8);
    }
  } else if (cur.kind == CERT_LRAT) {
    let rd = cur.lratCert;
    if (rd != null) {
      b.writeString(",\"lrat\":{\"numVars\":" as u8*);
      b.writeDecimalI32(rd.numVars);
      b.writeString(",\"clauses\":[" as u8*);
      let ci: i32 = 0;
      while (ci < rd.clauseCount) {
        if (ci > 0) b.writeByte(',' as u8);
        b.writeString("{\"id\":" as u8*);
        unsafe { b.writeDecimalI32(rd.clauseIds[ci]); }
        b.writeString(",\"lits\":" as u8*);
        unsafe {
          let s0 = rd.clauseOffsets[ci];
          let s1 = rd.clauseOffsets[ci + 1];
          writeI32ArrayJson(b, ((rd.clauseLits as usize) + ((s0 * 4) as usize)) as i32*, s1 - s0);
        }
        b.writeByte('}' as u8);
        ci += 1;
      }
      b.writeString("],\"steps\":[" as u8*);
      let si: i32 = 0;
      while (si < rd.stepCount) {
        if (si > 0) b.writeByte(',' as u8);
        b.writeString("{\"id\":" as u8*);
        unsafe { b.writeDecimalI32(rd.stepIds[si]); }
        b.writeString(",\"lits\":" as u8*);
        unsafe {
          let c0 = rd.stepLitOffsets[si];
          let c1 = rd.stepLitOffsets[si + 1];
          writeI32ArrayJson(b, ((rd.stepLits as usize) + ((c0 * 4) as usize)) as i32*, c1 - c0);
        }
        b.writeString(",\"hints\":" as u8*);
        unsafe {
          let h0 = rd.stepHintOffsets[si];
          let h1 = rd.stepHintOffsets[si + 1];
          writeI32ArrayJson(b, ((rd.stepHints as usize) + ((h0 * 4) as usize)) as i32*, h1 - h0);
        }
        b.writeByte('}' as u8);
        si += 1;
      }
      b.writeString("]}" as u8*);
    }
  } else if (cur.kind == CERT_EUF) {
    let ed = cur.eufCert;
    if (ed != null) {
      b.writeString(",\"euf\":{\"terms\":[" as u8*);
      let ti: i32 = 0;
      while (ti < ed.termCount) {
        if (ti > 0) b.writeByte(',' as u8);
        b.writeString("{\"kind\":" as u8*);
        unsafe { b.writeDecimalI32(ed.termKind[ti]); }
        b.writeString(",\"sym\":" as u8*);
        unsafe { b.writeDecimalI32(ed.termSym[ti]); }
        b.writeString(",\"args\":" as u8*);
        unsafe {
          let a0 = ed.termArgOffsets[ti];
          let a1 = ed.termArgOffsets[ti + 1];
          writeI32ArrayJson(b, ((ed.termArgs as usize) + ((a0 * 4) as usize)) as i32*, a1 - a0);
        }
        b.writeByte('}' as u8);
        ti += 1;
      }
      b.writeString("],\"hyps\":[" as u8*);
      let hi: i32 = 0;
      while (hi < ed.hypCount) {
        if (hi > 0) b.writeByte(',' as u8);
        b.writeString("{\"lhs\":" as u8*);
        unsafe { b.writeDecimalI32(ed.hypLhs[hi]); }
        b.writeString(",\"rhs\":" as u8*);
        unsafe { b.writeDecimalI32(ed.hypRhs[hi]); }
        b.writeByte('}' as u8);
        hi += 1;
      }
      b.writeString("],\"steps\":[" as u8*);
      let si: i32 = 0;
      while (si < ed.stepCount) {
        if (si > 0) b.writeByte(',' as u8);
        b.writeString("{\"rule\":" as u8*);
        unsafe { b.writeDecimalI32(ed.stepRule[si]); }
        b.writeString(",\"a\":" as u8*);
        unsafe { b.writeDecimalI32(ed.stepA[si]); }
        b.writeString(",\"b\":" as u8*);
        unsafe { b.writeDecimalI32(ed.stepB[si]); }
        b.writeString(",\"p1\":" as u8*);
        unsafe { b.writeDecimalI32(ed.stepP1[si]); }
        b.writeString(",\"p2\":" as u8*);
        unsafe { b.writeDecimalI32(ed.stepP2[si]); }
        b.writeString(",\"prems\":" as u8*);
        unsafe {
          let cp0 = ed.stepCongOffsets[si];
          let cp1 = ed.stepCongOffsets[si + 1];
          writeI32ArrayJson(b, ((ed.stepCongPrems as usize) + ((cp0 * 4) as usize)) as i32*, cp1 - cp0);
        }
        b.writeByte('}' as u8);
        si += 1;
      }
      b.writeString("],\"goalLhs\":" as u8*);
      b.writeDecimalI32(ed.goalLhs);
      b.writeString(",\"goalRhs\":" as u8*);
      b.writeDecimalI32(ed.goalRhs);
      b.writeByte('}' as u8);
    }
  } else if (cur.kind == CERT_HORN) {
    let hd = cur.hornCert;
    if (hd != null) {
      let n = hd.numVars;
      b.writeString(",\"horn\":{\"numVars\":" as u8*);
      b.writeDecimalI32(n);
      b.writeString(",\"initCount\":" as u8*);
      b.writeDecimalI32(hd.initCount);
      b.writeString(",\"initCoeffs\":" as u8*);
      writeI32ArrayJson(b, hd.initCoeffs, hd.initCount * n);
      b.writeString(",\"initRhs\":" as u8*);
      writeI32ArrayJson(b, hd.initRhs, hd.initCount);
      b.writeString(",\"transCount\":" as u8*);
      b.writeDecimalI32(hd.transCount);
      b.writeString(",\"transCoeffs\":" as u8*);
      writeI32ArrayJson(b, hd.transCoeffs, hd.transCount * n * 2);
      b.writeString(",\"transRhs\":" as u8*);
      writeI32ArrayJson(b, hd.transRhs, hd.transCount);
      b.writeString(",\"badCount\":" as u8*);
      b.writeDecimalI32(hd.badCount);
      b.writeString(",\"badCoeffs\":" as u8*);
      writeI32ArrayJson(b, hd.badCoeffs, hd.badCount * n);
      b.writeString(",\"badRhs\":" as u8*);
      writeI32ArrayJson(b, hd.badRhs, hd.badCount);
      b.writeString(",\"invCount\":" as u8*);
      b.writeDecimalI32(hd.invCount);
      b.writeString(",\"invCoeffs\":" as u8*);
      writeI32ArrayJson(b, hd.invCoeffs, hd.invCount * n);
      b.writeString(",\"invRhs\":" as u8*);
      writeI32ArrayJson(b, hd.invRhs, hd.invCount);
      b.writeString(",\"initWeights\":" as u8*);
      writeI32ArrayJson(b, hd.initWeights, hd.invCount * hd.initCount);
      b.writeString(",\"stepWeights\":" as u8*);
      writeI32ArrayJson(b, hd.stepWeights, hd.invCount * (hd.invCount + hd.transCount));
      b.writeString(",\"badWeights\":" as u8*);
      writeI32ArrayJson(b, hd.badWeights, hd.invCount + hd.badCount);
      b.writeByte('}' as u8);
    }
  } else if (cur.kind == CERT_SOS_CHOLESKY) {
    let sd = cur.sosCert;
    if (sd != null) {
      let n2 = sd.dim * sd.dim;
      b.writeString(",\"sos\":{\"dim\":" as u8*);
      b.writeDecimalI32(sd.dim);
      b.writeString(",\"scaleDenom\":" as u8*);
      writeDecimalI64(b, sd.scaleDenom);
      b.writeString(",\"qMat\":" as u8*);
      writeI64ArrayJson(b, sd.qMat, n2);
      b.writeString(",\"lMat\":" as u8*);
      writeI64ArrayJson(b, sd.lMat, n2);
      if (sd.polyMonoCount > 0) {
        b.writeString(",\"polyMonoCount\":" as u8*);
        b.writeDecimalI32(sd.polyMonoCount);
        b.writeString(",\"polyCoeffs\":" as u8*);
        writeI64ArrayJson(b, sd.polyCoeffs, sd.polyMonoCount);
        b.writeString(",\"prodMono\":" as u8*);
        writeI32ArrayJson(b, sd.prodMono, n2);
      }
      b.writeByte('}' as u8);
    }
  } else if (cur.kind == CERT_EGRAPH) {
    let gd = cur.egraphCert;
    if (gd != null) {
      b.writeString(",\"egraph\":{\"exprs\":[" as u8*);
      let ei: i32 = 0;
      while (ei < gd.exprCount) {
        if (ei > 0) b.writeByte(',' as u8);
        b.writeString("{\"kind\":" as u8*);
        unsafe { b.writeDecimalI32(gd.exprKind[ei]); }
        b.writeString(",\"val\":" as u8*);
        unsafe { writeDecimalI64(b, gd.exprVal[ei]); }
        b.writeString(",\"l\":" as u8*);
        unsafe { b.writeDecimalI32(gd.exprL[ei]); }
        b.writeString(",\"r\":" as u8*);
        unsafe { b.writeDecimalI32(gd.exprR[ei]); }
        b.writeByte('}' as u8);
        ei += 1;
      }
      b.writeString("],\"steps\":[" as u8*);
      let si: i32 = 0;
      while (si < gd.stepCount) {
        if (si > 0) b.writeByte(',' as u8);
        b.writeString("{\"rule\":" as u8*);
        unsafe { b.writeDecimalI32(gd.stepRule[si]); }
        b.writeString(",\"from\":" as u8*);
        unsafe { b.writeDecimalI32(gd.stepFrom[si]); }
        b.writeString(",\"to\":" as u8*);
        unsafe { b.writeDecimalI32(gd.stepTo[si]); }
        b.writeString(",\"p1\":" as u8*);
        unsafe { b.writeDecimalI32(gd.stepP1[si]); }
        b.writeString(",\"p2\":" as u8*);
        unsafe { b.writeDecimalI32(gd.stepP2[si]); }
        b.writeByte('}' as u8);
        si += 1;
      }
      b.writeString("],\"goalFrom\":" as u8*);
      b.writeDecimalI32(gd.goalFrom);
      b.writeString(",\"goalTo\":" as u8*);
      b.writeDecimalI32(gd.goalTo);
      b.writeByte('}' as u8);
    }
  }
  b.writeByte('}' as u8);
}

export function emitCertsJson(): void {
  let b = new ByteBuffer(1024);
  b.writeByte('[' as u8);
  let cur = gCertsHead;
  let first = true;
  while (cur != null) {
    if (!first) b.writeByte(',' as u8);
    writeCertPayloadJson(b, cur);
    first = false;
    cur = cur.next;
  }
  b.writeString("]\n" as u8*);
  print(b.data as usize, b.len as usize);
}
