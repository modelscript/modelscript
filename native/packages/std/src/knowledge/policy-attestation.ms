// SPDX-License-Identifier: AGPL-3.0-or-later
// Compliance/RBAC Policy Store, SHA-256, & Semantic Attestation (re-exported by std/knowledge/ontology-ext.ms).

// Extended Ontology, Manufacturing SHACL, Dense Integer SWRL, Policy Store,
// Cryptographic Semantic Attestation, Federated Dossier, Semantic History,
// Allen Interval Temporal Bridge, and Binary Warm-Start Snapshot Store.
// Ported from packages/ontology/src/{bfo_vocabulary,manufacturing_shacl,
//   swrl_int_engine,policy_store,semantic_attestation,federated_dossier,
//   semantic_history,temporal_bridge,warm_start_snapshot}.ts.

import { knAlloc, knLoadU8, knStoreU8, knLoadI32, knStoreI32, knLoadI64, knStoreI64, knLoadF64, knStoreF64, knCopy } from "./support";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "./support";
import {
  StdBuf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufPatch32,
  stdBufReset,
  stdBufSlice,
  stdBufStr,
  stdBufU32,
} from "./support";
import {
  StringInterner,
  stringInternerIntern,
  stringInternerLen,
  stringInternerNew,
  stringInternerPtr,
} from "./support";
import { Octagon, octAddDiff, octAddLower, octAddUpper, octClose, octGet, octNew, octUpperBound } from "./verify-lite";
import {
  OntologyModel,
  ontoAddClass,
  ontoAddDisjoint,
  ontoAddDomain,
  ontoAddFact,
  ontoAddRange,
  ontoAddSubClass,
  ontoAddSymmetric,
  ontoAddTransitive,
  ontoDynamicNew,
  ontoIntern,
  ontoIsSubtype,
} from "./ontology";
import { DatalogEngine, DlFact } from "./verify-lite";
import { TypeReasoner } from "./reasoner";
import { taxComputeIntervals } from "./taxonomy";
import {
  ShaclConstraint,
  ShaclDatatype,
  ShaclSeverity,
  ShaclValidator,
  ShapeId,
  TermId,
  ValidationReport,
} from "./shacl";
export * from "./ontology-ext-core";

// ============================================================================
// 4. Policy Store (policy_store.ts) — Compliance & RBAC Policy Engine
// ============================================================================

export enum PolicyKind {
  ComplianceShape = 0,
  RbacAccess = 1,
}

export enum PolicyRole {
  Viewer = 0,
  Engineer = 1,
  Reviewer = 2,
  Auditor = 3,
  Admin = 4,
}

export enum PolicyEffect {
  Deny = 0,
  Allow = 1,
}

export class PolicyStore {
  count: i32;
  cap: i32;
  kinds: i32*;
  namePtrs: usize*;
  nameLens: i32*;
  stdRefPtrs: usize*;
  stdRefLens: i32*;
  targetClasses: i32*;
  paths: i32*;
  constraints: i32*;
  severities: i32*;
  minCounts: i32*;
  maxCounts: i32*;
  minVals: f64*;
  maxVals: f64*;
  minRoles: i32*;
  resourceIds: i32*;
  actionIds: i32*;
  effects: i32*;
  enabled: u8*;

  static create(initCap: i32): PolicyStore {
    unsafe {
    let c: i32 = initCap if initCap > 8 else 32;
    let ps: PolicyStore = new PolicyStore();
    ps.count = 0;
    ps.cap = c;
    ps.kinds = knAlloc(c * 4) as i32*;
    ps.namePtrs = knAlloc(c * 8) as usize*;
    ps.nameLens = knAlloc(c * 4) as i32*;
    ps.stdRefPtrs = knAlloc(c * 8) as usize*;
    ps.stdRefLens = knAlloc(c * 4) as i32*;
    ps.targetClasses = knAlloc(c * 4) as i32*;
    ps.paths = knAlloc(c * 4) as i32*;
    ps.constraints = knAlloc(c * 4) as i32*;
    ps.severities = knAlloc(c * 4) as i32*;
    ps.minCounts = knAlloc(c * 4) as i32*;
    ps.maxCounts = knAlloc(c * 4) as i32*;
    ps.minVals = knAlloc(c * 8) as f64*;
    ps.maxVals = knAlloc(c * 8) as f64*;
    ps.minRoles = knAlloc(c * 4) as i32*;
    ps.resourceIds = knAlloc(c * 4) as i32*;
    ps.actionIds = knAlloc(c * 4) as i32*;
    ps.effects = knAlloc(c * 4) as i32*;
    ps.enabled = knAlloc(c) as u8*;
    return ps;
      }
  }

  ensureCap(): void {
    unsafe {
    if (this.count < this.cap) return;
    let nc: i32 = this.cap * 2;
    let nK: i32* = knAlloc(nc * 4) as i32*;
    let nNp: usize* = knAlloc(nc * 8) as usize*;
    let nNl: i32* = knAlloc(nc * 4) as i32*;
    let nSp: usize* = knAlloc(nc * 8) as usize*;
    let nSl: i32* = knAlloc(nc * 4) as i32*;
    let nTc: i32* = knAlloc(nc * 4) as i32*;
    let nPa: i32* = knAlloc(nc * 4) as i32*;
    let nCo: i32* = knAlloc(nc * 4) as i32*;
    let nSe: i32* = knAlloc(nc * 4) as i32*;
    let nMn: i32* = knAlloc(nc * 4) as i32*;
    let nMx: i32* = knAlloc(nc * 4) as i32*;
    let nMv: f64* = knAlloc(nc * 8) as f64*;
    let nXv: f64* = knAlloc(nc * 8) as f64*;
    let nMr: i32* = knAlloc(nc * 4) as i32*;
    let nRs: i32* = knAlloc(nc * 4) as i32*;
    let nAc: i32* = knAlloc(nc * 4) as i32*;
    let nEf: i32* = knAlloc(nc * 4) as i32*;
    let nEn: u8* = knAlloc(nc) as u8*;
    for (let i: i32 = 0; i < this.count; i += 1) {
      nK[i] = this.kinds[i];
      nNp[i] = this.namePtrs[i];
      nNl[i] = this.nameLens[i];
      nSp[i] = this.stdRefPtrs[i];
      nSl[i] = this.stdRefLens[i];
      nTc[i] = this.targetClasses[i];
      nPa[i] = this.paths[i];
      nCo[i] = this.constraints[i];
      nSe[i] = this.severities[i];
      nMn[i] = this.minCounts[i];
      nMx[i] = this.maxCounts[i];
      nMv[i] = this.minVals[i];
      nXv[i] = this.maxVals[i];
      nMr[i] = this.minRoles[i];
      nRs[i] = this.resourceIds[i];
      nAc[i] = this.actionIds[i];
      nEf[i] = this.effects[i];
      nEn[i] = this.enabled[i];
    }
    this.kinds = nK;
    this.namePtrs = nNp;
    this.nameLens = nNl;
    this.stdRefPtrs = nSp;
    this.stdRefLens = nSl;
    this.targetClasses = nTc;
    this.paths = nPa;
    this.constraints = nCo;
    this.severities = nSe;
    this.minCounts = nMn;
    this.maxCounts = nMx;
    this.minVals = nMv;
    this.maxVals = nXv;
    this.minRoles = nMr;
    this.resourceIds = nRs;
    this.actionIds = nAc;
    this.effects = nEf;
    this.enabled = nEn;
    this.cap = nc;
      }
  }

  addComplianceRule(
    namePtr: usize,
    nameLen: i32,
    stdRefPtr: usize,
    stdRefLen: i32,
    targetClass: TermId,
    path: TermId,
    constraint: ShaclConstraint,
    minCount: i32,
    maxCount: i32,
    minVal: f64,
    maxVal: f64,
    severity: ShaclSeverity
  ): PolicyId {
    unsafe {
    this.ensureCap();
    let idx: i32 = this.count;
    this.kinds[idx] = PolicyKind.ComplianceShape as i32;
    this.namePtrs[idx] = namePtr;
    this.nameLens[idx] = nameLen;
    this.stdRefPtrs[idx] = stdRefPtr;
    this.stdRefLens[idx] = stdRefLen;
    this.targetClasses[idx] = targetClass as i32;
    this.paths[idx] = path as i32;
    this.constraints[idx] = constraint as i32;
    this.severities[idx] = severity as i32;
    this.minCounts[idx] = minCount;
    this.maxCounts[idx] = maxCount;
    this.minVals[idx] = minVal;
    this.maxVals[idx] = maxVal;
    this.minRoles[idx] = 0;
    this.resourceIds[idx] = 0;
    this.actionIds[idx] = 0;
    this.effects[idx] = PolicyEffect.Allow as i32;
    this.enabled[idx] = 1u8;
    this.count = idx + 1;
    return idx as PolicyId;
      }
  }

  addRbacRule(
    namePtr: usize,
    nameLen: i32,
    minRole: PolicyRole,
    resourceId: i32,
    actionId: i32,
    effect: PolicyEffect
  ): PolicyId {
    unsafe {
    this.ensureCap();
    let idx: i32 = this.count;
    this.kinds[idx] = PolicyKind.RbacAccess as i32;
    this.namePtrs[idx] = namePtr;
    this.nameLens[idx] = nameLen;
    this.stdRefPtrs[idx] = 0;
    this.stdRefLens[idx] = 0;
    this.targetClasses[idx] = 0;
    this.paths[idx] = 0;
    this.constraints[idx] = 0;
    this.severities[idx] = 0;
    this.minCounts[idx] = 0;
    this.maxCounts[idx] = 0;
    this.minVals[idx] = 0.0;
    this.maxVals[idx] = 0.0;
    this.minRoles[idx] = minRole as i32;
    this.resourceIds[idx] = resourceId;
    this.actionIds[idx] = actionId;
    this.effects[idx] = effect as i32;
    this.enabled[idx] = 1u8;
    this.count = idx + 1;
    return idx as PolicyId;
      }
  }

  setEnabled(id: PolicyId, isEnabled: bool): void {
    unsafe {
    let idx: i32 = id as i32;
    if (idx < 0 || idx >= this.count) return;
    this.enabled[idx] = (1 if isEnabled else 0) as u8;
      }
  }

  isEnabled(id: PolicyId): bool {
    unsafe {
    let idx: i32 = id as i32;
    if (idx < 0 || idx >= this.count) return false;
    return this.enabled[idx] != (0u8);
      }
  }

  // Deny-overrides evaluation: if any enabled RBAC rule for (resourceId, actionId) with matching role
  // specifies Deny, returns false. Otherwise requires at least one matching Allow rule.
  evaluateAccess(role: PolicyRole, resourceId: i32, actionId: i32): bool {
    unsafe {
    let allowed: bool = false;
    let roleRank: i32 = role as i32;
    for (let i: i32 = 0; i < this.count; i += 1) {
      if (this.enabled[i] == (0u8)) continue;
      if (this.kinds[i] != (PolicyKind.RbacAccess as i32)) continue;
      let resMatch: bool = this.resourceIds[i] == 0 || this.resourceIds[i] == resourceId;
      let actMatch: bool = this.actionIds[i] == 0 || this.actionIds[i] == actionId;
      if (!resMatch || !actMatch) continue;
      let eff: PolicyEffect = this.effects[i] as PolicyEffect;
      if (eff == PolicyEffect.Deny) {
          if (roleRank <= this.minRoles[i]) return false;
        } else if (eff == PolicyEffect.Allow) {
          if (roleRank >= this.minRoles[i]) allowed = true;
        }
    }
    return allowed;
      }
  }

  mergeIntoShacl(validator: ShaclValidator): i32 {
    unsafe {
    if ((validator as usize) == 0) return 0;
    let merged: i32 = 0;
    for (let i: i32 = 0; i < this.count; i += 1) {
      if (this.enabled[i] == (0u8)) continue;
      if (this.kinds[i] != (PolicyKind.ComplianceShape as i32)) continue;
      let tc: TermId = this.targetClasses[i] as TermId;
      let pa: TermId = this.paths[i] as TermId;
      let cons: ShaclConstraint = this.constraints[i] as ShaclConstraint;
      let sev: ShaclSeverity = this.severities[i] as ShaclSeverity;
      if (cons == ShaclConstraint.MinCount) { validator.addMinCount(tc, pa, this.minCounts[i], sev); } else if (cons == ShaclConstraint.MaxCount) { validator.addMaxCount(tc, pa, this.maxCounts[i], sev); } else if (cons == ShaclConstraint.MinInclusive) { validator.addRange(tc, pa, cons, this.minVals[i], sev); } else if (cons == ShaclConstraint.MinExclusive) { validator.addRange(tc, pa, cons, this.minVals[i], sev); } else if (cons == ShaclConstraint.MaxInclusive) { validator.addRange(tc, pa, cons, this.maxVals[i], sev); } else if (cons == ShaclConstraint.MaxExclusive) { validator.addRange(tc, pa, cons, this.maxVals[i], sev); } else {}
      merged += 1;
    }
    return merged;
      }
  }

  serializeJson(buf: StdBuf): i32 {
    unsafe {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr as StdBuf);
    stdBufStr(bPtr as StdBuf, "{\"schemaVersion\":\"1.0\",\"policies\":[" as u8*);
    let first: bool = true;
    for (let i: i32 = 0; i < this.count; i += 1) {
      if (!first) stdBufByte(bPtr as StdBuf, 44);
      first = false;
      stdBufStr(bPtr as StdBuf, "{\"policyId\":\"" as u8*);
      if (this.namePtrs[i] != 0 && this.nameLens[i] > 0) {
        stdBufSlice(bPtr as StdBuf, this.namePtrs[i], this.nameLens[i]);
      } else {
        stdBufI32(bPtr as StdBuf, i);
      }
      stdBufStr(bPtr as StdBuf, "\",\"enabled\":" as u8*);
      stdBufStr(bPtr as StdBuf, ("true" if this.enabled[i] != (0u8) else "false") as u8*);
      if (this.stdRefPtrs[i] != 0 && this.stdRefLens[i] > 0) {
        stdBufStr(bPtr as StdBuf, ",\"standardRef\":\"" as u8*);
        stdBufSlice(bPtr as StdBuf, this.stdRefPtrs[i], this.stdRefLens[i]);
        stdBufByte(bPtr as StdBuf, 34);
      }
      stdBufByte(bPtr as StdBuf, 125);
    }
    stdBufStr(bPtr as StdBuf, "]}" as u8*);
    return stdBufLen(bPtr as StdBuf) - startLen;
      }
  }
}

// ============================================================================
// 5. SHA-256, Semantic Attestation & Federated Dossier
//    (semantic_attestation.ts & federated_dossier.ts)
// ============================================================================

function sha256Rotr(x: u32, n: u32): u32 {
  return (x >> n) | (x << ((32u32) - n));
}

function sha256FillK(k64: u32*): void {
  unsafe {
  k64[0] = 0x428a2f98 as u32; k64[1] = 0x71374491 as u32; k64[2] = 0xb5c0fbcf as u32; k64[3] = 0xe9b5dba5 as u32;
  k64[4] = 0x3956c25b as u32; k64[5] = 0x59f111f1 as u32; k64[6] = 0x923f82a4 as u32; k64[7] = 0xab1c5ed5 as u32;
  k64[8] = 0xd807aa98 as u32; k64[9] = 0x12835b01 as u32; k64[10] = 0x243185be as u32; k64[11] = 0x550c7dc3 as u32;
  k64[12] = 0x72be5d74 as u32; k64[13] = 0x80deb1fe as u32; k64[14] = 0x9bdc06a7 as u32; k64[15] = 0xc19bf174 as u32;
  k64[16] = 0xe49b69c1 as u32; k64[17] = 0xefbe4786 as u32; k64[18] = 0x0fc19dc6 as u32; k64[19] = 0x240ca1cc as u32;
  k64[20] = 0x2de92c6f as u32; k64[21] = 0x4a7484aa as u32; k64[22] = 0x5cb0a9dc as u32; k64[23] = 0x76f988da as u32;
  k64[24] = 0x983e5152 as u32; k64[25] = 0xa831c66d as u32; k64[26] = 0xb00327c8 as u32; k64[27] = 0xbf597fc7 as u32;
  k64[28] = 0xc6e00bf3 as u32; k64[29] = 0xd5a79147 as u32; k64[30] = 0x06ca6351 as u32; k64[31] = 0x14292967 as u32;
  k64[32] = 0x27b70a85 as u32; k64[33] = 0x2e1b2138 as u32; k64[34] = 0x4d2c6dfc as u32; k64[35] = 0x53380d13 as u32;
  k64[36] = 0x650a7354 as u32; k64[37] = 0x766a0abb as u32; k64[38] = 0x81c2c92e as u32; k64[39] = 0x92722c85 as u32;
  k64[40] = 0xa2bfe8a1 as u32; k64[41] = 0xa81a664b as u32; k64[42] = 0xc24b8b70 as u32; k64[43] = 0xc76c51a3 as u32;
  k64[44] = 0xd192e819 as u32; k64[45] = 0xd6990624 as u32; k64[46] = 0xf40e3585 as u32; k64[47] = 0x106aa070 as u32;
  k64[48] = 0x19a4c116 as u32; k64[49] = 0x1e376c08 as u32; k64[50] = 0x2748774c as u32; k64[51] = 0x34b0bcb5 as u32;
  k64[52] = 0x391c0cb3 as u32; k64[53] = 0x4ed8aa4a as u32; k64[54] = 0x5b9cca4f as u32; k64[55] = 0x682e6ff3 as u32;
  k64[56] = 0x748f82ee as u32; k64[57] = 0x78a5636f as u32; k64[58] = 0x84c87814 as u32; k64[59] = 0x8cc70208 as u32;
  k64[60] = 0x90befffa as u32; k64[61] = 0xa4506ceb as u32; k64[62] = 0xbef9a3f7 as u32; k64[63] = 0xc67178f2 as u32;
  }
}

function sha256CompressBlock(block64: u8*, state8: u32*, w64: u32*, k64: u32*): void {
  unsafe {
  for (let i: i32 = 0; i < 16; i += 1) {
    let off: i32 = i * 4;
    w64[i] = ((block64[off] as u32) << (24u32)) |
      ((block64[off + 1] as u32) << (16u32)) |
      ((block64[off + 2] as u32) << (8u32)) |
      (block64[off + 3] as u32);
  }
  for (let i: i32 = 16; i < 64; i += 1) {
    let x15: u32 = w64[i - 15];
    let x2: u32 = w64[i - 2];
    let s0: u32 = sha256Rotr(x15, 7u32) ^ sha256Rotr(x15, 18u32) ^ (x15 >> (3u32));
    let s1: u32 = sha256Rotr(x2, 17u32) ^ sha256Rotr(x2, 19u32) ^ (x2 >> (10u32));
    w64[i] = w64[i - 16] + s0 + w64[i - 7] + s1;
  }

  let a: u32 = state8[0];
  let b: u32 = state8[1];
  let c: u32 = state8[2];
  let d: u32 = state8[3];
  let e: u32 = state8[4];
  let f: u32 = state8[5];
  let g: u32 = state8[6];
  let hh: u32 = state8[7];

  for (let i: i32 = 0; i < 64; i += 1) {
    let s1: u32 = sha256Rotr(e, 6u32) ^ sha256Rotr(e, 11u32) ^ sha256Rotr(e, 25u32);
    let ch: u32 = (e & f) ^ ((~e) & g);
    let temp1: u32 = hh + s1 + ch + k64[i] + w64[i];
    let s0: u32 = sha256Rotr(a, 2u32) ^ sha256Rotr(a, 13u32) ^ sha256Rotr(a, 22u32);
    let maj: u32 = (a & b) ^ (a & c) ^ (b & c);
    let temp2: u32 = s0 + maj;
    hh = g;
    g = f;
    f = e;
    e = d + temp1;
    d = c;
    c = b;
    b = a;
    a = temp1 + temp2;
  }

  state8[0] = state8[0] + a;
  state8[1] = state8[1] + b;
  state8[2] = state8[2] + c;
  state8[3] = state8[3] + d;
  state8[4] = state8[4] + e;
  state8[5] = state8[5] + f;
  state8[6] = state8[6] + g;
  state8[7] = state8[7] + hh;
  }
}

export function sha256Compute(dataPtr: usize, dataLen: i32, outDigest32: u8*, scratch: ScratchPool): void {
  unsafe {
  let len: i32 = dataLen if dataLen > 0 else 0;
  let sc: ScratchScope = scratchScope(scratch);
  
    let state8: u32* = sc.allocBytes(32) as u32*;
    let w64: u32* = sc.allocBytes(256) as u32*;
    let k64: u32* = sc.allocBytes(256) as u32*;
    let block: u8* = sc.allocU8(64);
    sha256FillK(k64);

    state8[0] = 0x6a09e667 as u32;
    state8[1] = 0xbb67ae85 as u32;
    state8[2] = 0x3c6ef372 as u32;
    state8[3] = 0xa54ff53a as u32;
    state8[4] = 0x510e527f as u32;
    state8[5] = 0x9b05688c as u32;
    state8[6] = 0x1f83d9ab as u32;
    state8[7] = 0x5be0cd19 as u32;

    let pos: i32 = 0;
    while (pos + 64 <= len) {
      for (let i: i32 = 0; i < 64; i += 1) {
        block[i] = knLoadU8(dataPtr + ((pos + i) as usize));
      }
      sha256CompressBlock(block, state8, w64, k64);
      pos += 64;
    }

    let rem: i32 = len - pos;
    for (let i: i32 = 0; i < 64; i += 1) block[i] = 0u8;
    for (let i: i32 = 0; i < rem; i += 1) {
      block[i] = knLoadU8(dataPtr + ((pos + i) as usize));
    }
    block[rem] = 0x80 as u8;
    if (rem >= 56) {
      sha256CompressBlock(block, state8, w64, k64);
      for (let i: i32 = 0; i < 64; i += 1) block[i] = 0u8;
    }
    let bitLen: u64 = (len as u64) * (8u64);
    for (let i: i32 = 0; i < 8; i += 1) {
      let sh: u64 = ((7 - i) * 8) as u64;
      block[56 + i] = ((bitLen >> sh) & (0xff as u64)) as u8;
    }
    sha256CompressBlock(block, state8, w64, k64);

    for (let i: i32 = 0; i < 8; i += 1) {
      let word: u32 = state8[i];
      outDigest32[i * 4] = ((word >> (24u32)) & (0xff as u32)) as u8;
      outDigest32[i * 4 + 1] = ((word >> (16u32)) & (0xff as u32)) as u8;
      outDigest32[i * 4 + 2] = ((word >> (8u32)) & (0xff as u32)) as u8;
      outDigest32[i * 4 + 3] = (word & (0xff as u32)) as u8;
    }
  
    sc.exit();
  }
}

export function sha256ToHex(digest32: u8*, outHex64: u8*): void {
  unsafe {
  let hexDigits: u8* = "0123456789abcdef" as u8*;
  for (let i: i32 = 0; i < 32; i += 1) {
    let b: i32 = digest32[i] as i32;
    outHex64[i * 2] = hexDigits[(b >> 4) & 15];
    outHex64[i * 2 + 1] = hexDigits[b & 15];
  }
  }
}

export class SemanticAttestation {
  schemaVersion: i32;
  shaclProfilePtr: usize;
  shaclProfileLen: i32;
  commitShaPtr: usize;
  commitShaLen: i32;
  timestampPtr: usize;
  timestampLen: i32;
  isConsistent: bool;
  shaclViolationCount: i32;
  axiomCount: i32;
  payloadPtr: usize;
  payloadLen: i32;
  payloadDigest32: u8*;
  payloadHex64: u8*;
  manifestDigest32: u8*;
  manifestHex64: u8*;
  scratch: ScratchPool;

  computeManifestBytes(outBuf: StdBuf): void {
    unsafe {
    let bPtr: usize = outBuf as usize;
    stdBufReset(bPtr as StdBuf);
    stdBufSlice(bPtr as StdBuf, this.payloadHex64 as usize, 64);
    stdBufByte(bPtr as StdBuf, 124); // '|'
    if (this.shaclProfilePtr != 0 && this.shaclProfileLen > 0) {
      stdBufSlice(bPtr as StdBuf, this.shaclProfilePtr, this.shaclProfileLen);
    }
    stdBufByte(bPtr as StdBuf, 124);
    stdBufStr(bPtr as StdBuf, ("true" if this.isConsistent else "false") as u8*);
    stdBufByte(bPtr as StdBuf, 124);
    stdBufI32(bPtr as StdBuf, this.shaclViolationCount);
    stdBufByte(bPtr as StdBuf, 124);
    if (this.commitShaPtr != 0 && this.commitShaLen > 0) {
      stdBufSlice(bPtr as StdBuf, this.commitShaPtr, this.commitShaLen);
    }
    stdBufByte(bPtr as StdBuf, 124);
    if (this.timestampPtr != 0 && this.timestampLen > 0) {
      stdBufSlice(bPtr as StdBuf, this.timestampPtr, this.timestampLen);
    }
      }
  }

  static create(
    payloadPtr: usize,
    payloadLen: i32,
    shaclProfilePtr: usize,
    shaclProfileLen: i32,
    isConsistent: bool,
    shaclViolationCount: i32,
    axiomCount: i32,
    commitShaPtr: usize,
    commitShaLen: i32,
    timestampPtr: usize,
    timestampLen: i32
  ): SemanticAttestation {
    unsafe {
    let sa: SemanticAttestation = new SemanticAttestation();
    sa.schemaVersion = 1;
    sa.shaclProfilePtr = shaclProfilePtr;
    sa.shaclProfileLen = shaclProfileLen;
    sa.commitShaPtr = commitShaPtr;
    sa.commitShaLen = commitShaLen;
    sa.timestampPtr = timestampPtr;
    sa.timestampLen = timestampLen;
    sa.isConsistent = isConsistent;
    sa.shaclViolationCount = shaclViolationCount;
    sa.axiomCount = axiomCount;
    sa.payloadPtr = payloadPtr;
    sa.payloadLen = payloadLen;
    sa.payloadDigest32 = knAlloc(32) as u8*;
    sa.payloadHex64 = knAlloc(65) as u8*;
    sa.manifestDigest32 = knAlloc(32) as u8*;
    sa.manifestHex64 = knAlloc(65) as u8*;
    sa.scratch = scratchPoolNew(4096);

    sha256Compute(payloadPtr, payloadLen, sa.payloadDigest32, sa.scratch);
    sha256ToHex(sa.payloadDigest32, sa.payloadHex64);
    sa.payloadHex64[64] = 0u8;

    let mBuf: StdBuf = stdBufNew(256) as StdBuf;
    sa.computeManifestBytes(mBuf);
    let mbPtr: usize = mBuf as usize;
    sha256Compute(stdBufDataPtr(mBuf), stdBufLen(mBuf), sa.manifestDigest32, sa.scratch);
    sha256ToHex(sa.manifestDigest32, sa.manifestHex64);
    sa.manifestHex64[64] = 0u8;
    return sa;
      }
  }

  verify(): bool {
    unsafe {
    let actualPayload: u8* = knAlloc(32) as u8*;
    sha256Compute(this.payloadPtr, this.payloadLen, actualPayload, this.scratch);
    for (let i: i32 = 0; i < 32; i += 1) {
      if (actualPayload[i] != this.payloadDigest32[i]) return false;
    }
    let mBuf: StdBuf = stdBufNew(256) as StdBuf;
    this.computeManifestBytes(mBuf);
    let mbPtr: usize = mBuf as usize;
    let actualManifest: u8* = knAlloc(32) as u8*;
    sha256Compute(stdBufDataPtr(mBuf), stdBufLen(mBuf), actualManifest, this.scratch);
    for (let i: i32 = 0; i < 32; i += 1) {
      if (actualManifest[i] != this.manifestDigest32[i]) return false;
    }
    return true;
      }
  }

  formatSummary(buf: StdBuf): i32 {
    unsafe {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr as StdBuf);
    stdBufStr(bPtr as StdBuf, "{\"schemaVersion\":1,\"consistent\":" as u8*);
    stdBufStr(bPtr as StdBuf, ("true" if this.isConsistent else "false") as u8*);
    stdBufStr(bPtr as StdBuf, ",\"shaclViolations\":" as u8*);
    stdBufI32(bPtr as StdBuf, this.shaclViolationCount);
    stdBufStr(bPtr as StdBuf, ",\"axioms\":" as u8*);
    stdBufI32(bPtr as StdBuf, this.axiomCount);
    stdBufStr(bPtr as StdBuf, ",\"payloadSha256\":\"" as u8*);
    stdBufSlice(bPtr as StdBuf, this.payloadHex64 as usize, 64);
    stdBufStr(bPtr as StdBuf, "\",\"manifestSha256\":\"" as u8*);
    stdBufSlice(bPtr as StdBuf, this.manifestHex64 as usize, 64);
    stdBufStr(bPtr as StdBuf, "\"}" as u8*);
    return stdBufLen(bPtr as StdBuf) - startLen;
      }
  }
}

export enum DossierAxiomKind {
  ClassDecl = 0,
  IndividualDecl = 1,
  SubClassOf = 2,
  ClassAssertion = 3,
  ObjectPropAssertion = 4,
  DataPropAssertion = 5,
}

export class FederatedImportResult {
  trusted: bool;
  importedCount: i32;
  filteredCount: i32;
  reasonPtr: usize;
  reasonLen: i32;
}

function isStandardPublicIriPrefix(p: usize, len: i32, supPtr: usize, supLen: i32): bool {
  unsafe {
  if (extStartsWith(p, len, "bfo:" as usize, 4)) return true;
  if (extStartsWith(p, len, "iof:" as usize, 4)) return true;
  if (extStartsWith(p, len, "ro:" as usize, 3)) return true;
  if (extStartsWith(p, len, "cco:" as usize, 4)) return true;
  if (extStartsWith(p, len, "qudt:" as usize, 5)) return true;
  if (extStartsWith(p, len, "lca:" as usize, 4)) return true;
  if (supLen > 0 && extStartsWith(p, len, "supplier:" as usize, 9)) {
    let remPtr: usize = p + 9;
    let remLen: i32 = len - 9;
    if (remLen > supLen && extStartsWith(remPtr, remLen, supPtr, supLen) && knLoadU8(remPtr + (supLen as usize)) == 58) {
      return true;
    }
  }
  return false;
  }
}

function isPublicInterfaceClassIri(p: usize, len: i32): bool {
  unsafe {
  if (extBytesEq(p, len, "iof:Port" as usize, 8)) return true;
  if (extBytesEq(p, len, "iof:SystemInterface" as usize, 19)) return true;
  if (extBytesEq(p, len, "iof:RequirementSpecification" as usize, 28)) return true;
  if (extBytesEq(p, len, "iof:EngineeredSystem" as usize, 20)) return true;
  if (extBytesEq(p, len, "iof:Component" as usize, 13)) return true;
  if (extBytesEq(p, len, "iof:VerifiedEntity" as usize, 18)) return true;
  if (extBytesEq(p, len, "iof:ViolatedEntity" as usize, 18)) return true;
  if (extBytesEq(p, len, "iof:ElectricalPort" as usize, 18)) return true;
  if (extBytesEq(p, len, "iof:ThermalPort" as usize, 17)) return true;
  if (extBytesEq(p, len, "iof:MechanicalRotationalPort" as usize, 28)) return true;
  if (extBytesEq(p, len, "iof:MechanicalTranslationalPort" as usize, 31)) return true;
  if (extBytesEq(p, len, "iof:HydraulicPort" as usize, 19)) return true;
  if (extBytesEq(p, len, "iof:PneumaticPort" as usize, 19)) return true;
  if (extBytesEq(p, len, "iof:SignalPort" as usize, 14)) return true;
  return false;
  }
}

function isPublicInterfacePropIri(p: usize, len: i32): bool {
  unsafe {
  if (extBytesEq(p, len, "iof:connected_to" as usize, 16)) return true;
  if (extBytesEq(p, len, "iof:satisfies" as usize, 13)) return true;
  if (extBytesEq(p, len, "iof:verifies" as usize, 12)) return true;
  if (extBytesEq(p, len, "qudt:unit" as usize, 9)) return true;
  if (extBytesEq(p, len, "iof:safetyMargin" as usize, 16)) return true;
  if (extBytesEq(p, len, "iof:verifiedByOracle" as usize, 20)) return true;
  return false;
  }
}

export class FederatedDossier {
  supplierIdPtr: usize;
  supplierIdLen: i32;
  attestation: SemanticAttestation;
  interner: StringInterner;
  scratchBuf: StdBuf;
  axCount: i32;
  axCap: i32;
  axKinds: i32*;
  axA: i32*;
  axB: i32*;
  axC: i32*;

  static create(supplierIdPtr: usize, supplierIdLen: i32, attestation: SemanticAttestation): FederatedDossier {
    unsafe {
    let fd: FederatedDossier = new FederatedDossier();
    fd.supplierIdPtr = supplierIdPtr;
    fd.supplierIdLen = supplierIdLen;
    fd.attestation = attestation;
    fd.interner = stringInternerNew(128, 4096) as StringInterner;
    fd.scratchBuf = stdBufNew(256) as StdBuf;
    fd.axCap = 64;
    fd.axCount = 0;
    fd.axKinds = knAlloc(fd.axCap * 4) as i32*;
    fd.axA = knAlloc(fd.axCap * 4) as i32*;
    fd.axB = knAlloc(fd.axCap * 4) as i32*;
    fd.axC = knAlloc(fd.axCap * 4) as i32*;
    return fd;
      }
  }

  internStr(p: usize, len: i32): i32 {
    unsafe {
    if (p == 0 || len <= 0) return 0;
    let raw: i32 = stringInternerIntern(this.interner, p, len);
    return raw + 1 if raw >= 0 else 0;
      }
  }

  termPtr(id: i32): usize {
    unsafe {
    return stringInternerPtr(this.interner, id - 1) if id > 0 else 0;
      }
  }

  termLen(id: i32): i32 {
    unsafe {
    return stringInternerLen(this.interner, id - 1) if id > 0 else 0;
      }
  }

  addAxiom(
    kind: DossierAxiomKind,
    aPtr: usize,
    aLen: i32,
    bPtr: usize,
    bLen: i32,
    cPtr: usize,
    cLen: i32
  ): DossierAxiomId {
    unsafe {
    if (this.axCount >= this.axCap) {
      let nc: i32 = this.axCap * 2;
      let nK: i32* = knAlloc(nc * 4) as i32*;
      let nA: i32* = knAlloc(nc * 4) as i32*;
      let nB: i32* = knAlloc(nc * 4) as i32*;
      let nC: i32* = knAlloc(nc * 4) as i32*;
      for (let i: i32 = 0; i < this.axCount; i += 1) {
        nK[i] = this.axKinds[i];
        nA[i] = this.axA[i];
        nB[i] = this.axB[i];
        nC[i] = this.axC[i];
      }
      this.axKinds = nK;
      this.axA = nA;
      this.axB = nB;
      this.axC = nC;
      this.axCap = nc;
    }
    let idx: i32 = this.axCount;
    this.axKinds[idx] = kind as i32;
    this.axA[idx] = this.internStr(aPtr, aLen);
    this.axB[idx] = this.internStr(bPtr, bLen);
    this.axC[idx] = this.internStr(cPtr, cLen);
    this.axCount = idx + 1;
    return idx as DossierAxiomId;
      }
  }

  internNamespacedInto(targetOnto: OntologyModel, termId: i32): i32 {
    unsafe {
    if (termId <= 0) return 0;
    let p: usize = this.termPtr(termId);
    let len: i32 = this.termLen(termId);
    if (p == 0 || len <= 0) return 0;
    if (isStandardPublicIriPrefix(p, len, this.supplierIdPtr, this.supplierIdLen)) {
      return ontoIntern(targetOnto as usize, p, len);
    }
    let bPtr: usize = this.scratchBuf as usize;
    stdBufReset(bPtr as StdBuf);
    stdBufStr(bPtr as StdBuf, "supplier:" as u8*);
    if (this.supplierIdPtr != 0 && this.supplierIdLen > 0) {
      stdBufSlice(bPtr as StdBuf, this.supplierIdPtr, this.supplierIdLen);
    }
    stdBufByte(bPtr as StdBuf, 58); // ':'
    stdBufSlice(bPtr as StdBuf, p, len);
    return ontoIntern(targetOnto as usize, stdBufDataPtr(bPtr as StdBuf), stdBufLen(bPtr as StdBuf));
      }
  }

  isAxiomPublic(idx: i32): bool {
    unsafe {
    let kind: DossierAxiomKind = this.axKinds[idx] as DossierAxiomKind;
    let ok: bool = false;
    if (kind == DossierAxiomKind.ClassDecl) { ok = true; } else if (kind == DossierAxiomKind.IndividualDecl) { ok = true; } else if (kind == DossierAxiomKind.SubClassOf) {
        let sup: i32 = this.axB[idx];
        ok = isPublicInterfaceClassIri(this.termPtr(sup), this.termLen(sup));
      } else if (kind == DossierAxiomKind.ClassAssertion) {
        let cls: i32 = this.axA[idx];
        ok = isPublicInterfaceClassIri(this.termPtr(cls), this.termLen(cls));
      } else if (kind == DossierAxiomKind.ObjectPropAssertion) {
        let prop: i32 = this.axA[idx];
        ok = isPublicInterfacePropIri(this.termPtr(prop), this.termLen(prop));
      } else if (kind == DossierAxiomKind.DataPropAssertion) {
        let prop: i32 = this.axA[idx];
        ok = isPublicInterfacePropIri(this.termPtr(prop), this.termLen(prop));
      }
    return ok;
      }
  }

  verifyAndImport(
    targetOnto: OntologyModel,
    strictInterfaceOnly: bool
  ): FederatedImportResult {
    unsafe {
    let res: FederatedImportResult = new FederatedImportResult();
    res.trusted = false;
    res.importedCount = 0;
    res.filteredCount = 0;
    res.reasonPtr = 0;
    res.reasonLen = 0;

    if ((this.attestation as usize) == 0 || !this.attestation.verify()) {
      let msg: u8* = "Supplier dossier failed SHA-256 TriG integrity verification." as u8*;
      res.reasonPtr = msg as usize;
      res.reasonLen = extStrLen(msg);
      return res;
    }
    if (!this.attestation.isConsistent) {
      let msg: u8* = "Supplier dossier reports an inconsistent ontology state." as u8*;
      res.reasonPtr = msg as usize;
      res.reasonLen = extStrLen(msg);
      return res;
    }

    let op: usize = targetOnto as usize;
    let isAId: i32 = targetOnto.isAPredId;
    for (let i: i32 = 0; i < this.axCount; i += 1) {
      if (strictInterfaceOnly && !this.isAxiomPublic(i)) {
        res.filteredCount += 1;
        continue;
      }
      let kind: DossierAxiomKind = this.axKinds[i] as DossierAxiomKind;
      if (kind == DossierAxiomKind.ClassDecl) {
          this.internNamespacedInto(targetOnto, this.axA[i]);
          res.importedCount += 1;
        } else if (kind == DossierAxiomKind.IndividualDecl) {
          this.internNamespacedInto(targetOnto, this.axA[i]);
          res.importedCount += 1;
        } else if (kind == DossierAxiomKind.SubClassOf) {
          let subId: i32 = this.internNamespacedInto(targetOnto, this.axA[i]);
          let supId: i32 = this.internNamespacedInto(targetOnto, this.axB[i]);
          ontoAddSubClass(op, subId, supId);
          res.importedCount += 1;
        } else if (kind == DossierAxiomKind.ClassAssertion) {
          let clsId: i32 = this.internNamespacedInto(targetOnto, this.axA[i]);
          let indId: i32 = this.internNamespacedInto(targetOnto, this.axB[i]);
          ontoAddFact(op, isAId, indId, clsId, 0, 1);
          res.importedCount += 1;
        } else if (kind == DossierAxiomKind.ObjectPropAssertion) {
          let propId: i32 = this.internNamespacedInto(targetOnto, this.axA[i]);
          let subjId: i32 = this.internNamespacedInto(targetOnto, this.axB[i]);
          let objId: i32 = this.internNamespacedInto(targetOnto, this.axC[i]);
          ontoAddFact(op, propId, subjId, objId, 0, 1);
          res.importedCount += 1;
        } else if (kind == DossierAxiomKind.DataPropAssertion) {
          let propId: i32 = this.internNamespacedInto(targetOnto, this.axA[i]);
          let subjId: i32 = this.internNamespacedInto(targetOnto, this.axB[i]);
          let valId: i32 = ontoIntern(op, this.termPtr(this.axC[i]), this.termLen(this.axC[i]));
          ontoAddFact(op, propId, subjId, valId, 0, 1);
          res.importedCount += 1;
        }
    }
    if (targetOnto.reasonerPtr != 0) {
      taxComputeIntervals((targetOnto.reasonerPtr as TypeReasoner).taxPtr);
    }
    res.trusted = true;
    return res;
      }
  }
}

