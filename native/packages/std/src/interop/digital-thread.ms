// SPDX-License-Identifier: AGPL-3.0-or-later
// Polyglot Digital Thread:
// - 18-Domain N-Ary Alignment Hypergraph with overflow domains, staleness propagation, & conflict tracking
// - Polyglot Graph, TGG Pattern Engine, Correspondence Coordinator, & Envelope Compliance
// - W3C PROV-O Provenance Graph & Audit Engine (JSON-LD & PROV-N text export)
// - Deterministic Lockfile, Drift Diffing, & Non-Mutating What-If Queries
// - GD&T Tolerance Stack-Up, B-Rep Shape Refitter, Two-Phase Simplex Reconciler, & HTML Reporter
// Stage-0 compatible (zero generics, zero closures, strictly unsafe-audited).
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { abs, isFinite, max, sqrt } from "@modelscript/std/core/math";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

// ============================================================================
// Constants & Enums
// ============================================================================

export const MAX_THREAD_DOMAINS: i32 = 18;
export const THREAD_HEADER_WORDS: i32 = 6;
export const THREAD_STRIDE: i32 = 24; // 6 header words + 18 domain node slots

export const THREAD_FIELD_ID: i32 = 0;
export const THREAD_FIELD_MASK: i32 = 1;
export const THREAD_FIELD_STATUS: i32 = 2;
export const THREAD_FIELD_REVISION: i32 = 3;
export const THREAD_FIELD_RELATION: i32 = 4;
export const THREAD_FIELD_BRANCH: i32 = 5;

export const THREAD_STATUS_SYNCED: i32 = 1;
export const THREAD_STATUS_STALE: i32 = 2;
export const THREAD_STATUS_CONFLICT: i32 = 4;
export const THREAD_STATUS_REMOVED: i32 = 8;

export enum ThreadDomain {
  SysML2 = 0,
  Modelica = 1,
  CAD = 2,
  Requirements = 3,
  FEA = 4,
  CFD = 5,
  BOM = 6,
  FMU = 7,
  GDT = 8,
  Telemetry = 9,
  Safety = 10,
  Surrogate = 11,
  Manufacturing = 12,
  CostCarbon = 13,
  Verification = 14,
  Software = 15,
  PowerRMS = 16,
  PowerEMT = 17,
}

export enum ThreadRelation {
  Aligned = 0,
  Satisfies = 1,
  DerivesFrom = 2,
  Verifies = 3,
  Calibrates = 4,
  Manufactures = 5,
  Measures = 6,
  AllocatesTo = 7,
}

export enum ThreadLinkStatus {
  Sat = 0,
  Unsat = 1,
  Stale = 2,
}

export enum SemanticEnvelopeLevel {
  L0 = 0,
  L1 = 1,
  L2 = 2,
  L3 = 3,
}

export enum ProvAgentKind {
  Person = 0,
  SoftwareAgent = 1,
  Organization = 2,
}

export enum GdtToleranceKind {
  Flatness = 0,
  Straightness = 1,
  Circularity = 2,
  Cylindricity = 3,
  Perpendicularity = 4,
  Parallelism = 5,
  Angularity = 6,
  Position = 7,
  Concentricity = 8,
  Symmetry = 9,
  SurfaceProfile = 10,
  LineProfile = 11,
  CircularRunout = 12,
  TotalRunout = 13,
  LinearDimension = 14,
  Diameter = 15,
}

export enum ToleranceMethod {
  WorstCase = 0,
  Rss = 1,
  SixSigma = 2,
}

export enum ToleranceViolation {
  ViolNone = 0,
  ViolInterference = 1,
  ViolExcessivePlay = 2,
}

export enum ReconcileStatus {
  Optimal = 0,
  Infeasible = 1,
  Unbounded = 2,
  IterationLimit = 3,
}

export enum ConstraintSense {
  SenseLe = 0,
  SenseGe = 1,
  SenseEq = 2,
}

export enum ProjectionPlane {
  XY = 0,
  XZ = 1,
  YZ = 2,
}

export enum WhatIfFlip {
  Unchanged = 0,
  PassToFail = 1,
  FailToPass = 2,
}

// ============================================================================
// Internal Byte, Hash, Interner, & Diagnostic Helpers
// ============================================================================

function dtAsciiLower(c: i32): i32 {
  return (c + 32) if (c >= 65 && c <= 90) else c;
}

function dtIsAlphaNum(c: i32): bool {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function dtPopcount32(x: i32): i32 {
  let c: i32 = 0;
  let v: i32 = x;
  while (v != 0) {
    v = v & (v - 1);
    c += 1;
  }
  return c;
}

function dtCStrLen(s: u8*): i32 {
  if ((s as usize) == 0) return 0;
  let n: i32 = 0;
  unsafe {
    while (s[n] != 0u8) n += 1;
  }
  return n;
}

function dtCmpLex(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): i32 {
  let minL: i32 = aLen if aLen < bLen else bLen;
  unsafe {
    let pa = aPtr as u8*;
    let pb = bPtr as u8*;
    for (let i: i32 = 0; i < minL; i += 1) {
      let ca: i32 = pa[i] as i32;
      let cb: i32 = pb[i] as i32;
      if (ca != cb) return ca - cb;
    }
  }
  return aLen - bLen;
}

function dtEqAsciiCI(aPtr: usize, aLen: i32, litPtr: u8*, litLen: i32): bool {
  if (aLen != litLen || aPtr == 0) return false;
  unsafe {
    let pa = aPtr as u8*;
    for (let i: i32 = 0; i < litLen; i += 1) {
      if (dtAsciiLower(pa[i] as i32) != dtAsciiLower(litPtr[i] as i32)) return false;
    }
  }
  return true;
}

function dtFnv1a32(p: usize, len: i32, seed: u32): u32 {
  let h: u32 = seed;
  if (p == 0 || len <= 0) return h;
  unsafe {
    let bytes = p as u8*;
    for (let i: i32 = 0; i < len; i += 1) {
      h = h ^ (bytes[i] as u32);
      h = h * 16777619u32;
    }
  }
  return h;
}

function dtBufPushHex32(buf: ByteBuffer, val: u32): void {
  let shift: i32 = 28;
  while (shift >= 0) {
    let nib: i32 = ((val >> (shift as u32)) & 15u32) as i32;
    buf.writeByte((48 + nib) if nib < 10 else (87 + nib));
    shift -= 4;
  }
}

function dtHashHex64Into(p: usize, len: i32, outBuf: ByteBuffer): void {
  let hi: u32 = dtFnv1a32(p, len, 2166136261u32);
  let lo: u32 = dtFnv1a32(p, len, 2166136261u32 ^ (len as u32));
  lo = (lo ^ (hi >> 16u32)) * 16777619u32;
  dtBufPushHex32(outBuf, hi);
  dtBufPushHex32(outBuf, lo);
}

function dtBufPushF64Fixed(buf: ByteBuffer, val: f64, decimals: i32): void {
  if (!isFinite(val)) {
    unsafe {
      buf.writeString("NaN" as u8*);
    }
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    buf.writeByte(45);
    v = -v;
  }
  let scale: f64 = 1.0;
  for (let i: i32 = 0; i < decimals; i += 1) scale = scale * 10.0;
  let rounded: i64 = (v * scale + 0.5) as i64;
  let scaleI: i64 = scale as i64;
  let intPart: i64 = rounded / scaleI;
  let fracPart: i64 = rounded % scaleI;
  buf.writeDecimalI64(intPart);
  if (decimals > 0) {
    buf.writeByte(46);
    let div: i64 = scaleI / (10 as i64);
    while (div >= (1 as i64)) {
      buf.writeByte(48 + (((fracPart / div) % (10 as i64)) as i32));
      div = div / (10 as i64);
    }
  }
}

function dtBufWriteSlice(buf: ByteBuffer, p: usize, len: i32): void {
  if (p == 0 || len <= 0) return;
  unsafe {
    buf.writeBytes(p as u8*, len as isize);
  }
}

function dtBufWriteJsonEscaped(buf: ByteBuffer, p: usize, len: i32): void {
  if (p == 0 || len <= 0) return;
  unsafe {
    let s = p as u8*;
    for (let i: i32 = 0; i < len; i += 1) {
      let ch: i32 = s[i] as i32;
      if (ch == 34) buf.writeString("\\\"" as u8*);
      else if (ch == 92) buf.writeString("\\\\" as u8*);
      else if (ch == 10) buf.writeString("\\n" as u8*);
      else if (ch == 13) buf.writeString("\\r" as u8*);
      else if (ch == 9) buf.writeString("\\t" as u8*);
      else buf.writeByte(ch);
    }
  }
}

// Self-contained arena-backed string interner (zero generics, strict unsafe).
class DtStringInterner {
  count: i32;
  cap: i32;
  offsets: i32*;
  lens: i32*;
  hashes: u32*;
  buckets: i32*;
  bucketMask: i32;
  bytes: u8*;
  byteLen: i32;
  byteCap: i32;

  constructor(initEntries: i32, initBytes: i32) {
    let ec: i32 = initEntries if initEntries >= 16 else 64;
    let bc: i32 = 32;
    while (bc < ec * 2) bc = bc * 2;
    let byteC: i32 = initBytes if initBytes >= 256 else 4096;
    this.count = 0;
    this.cap = ec;
    this.bucketMask = bc - 1;
    this.byteLen = 0;
    this.byteCap = byteC;
    unsafe {
      this.offsets = alloc((ec as usize) * 4) as i32*;
      this.lens = alloc((ec as usize) * 4) as i32*;
      this.hashes = alloc((ec as usize) * 4) as u32*;
      this.buckets = alloc((bc as usize) * 4) as i32*;
      for (let i: i32 = 0; i < bc; i += 1) this.buckets[i] = -1;
      this.bytes = alloc(byteC as usize) as u8*;
    }
  }

  rehash(newBucketCount: i32): void {
    let mask: i32 = newBucketCount - 1;
    unsafe {
      let nb = alloc((newBucketCount as usize) * 4) as i32*;
      for (let i: i32 = 0; i < newBucketCount; i += 1) nb[i] = -1;
      for (let id: i32 = 0; id < this.count; id += 1) {
        let slot: i32 = (this.hashes[id] as i32) & mask;
        while (nb[slot] >= 0) slot = (slot + 1) & mask;
        nb[slot] = id;
      }
      this.buckets = nb;
      this.bucketMask = mask;
    }
  }

  intern(p: usize, len: i32): i32 {
    let n: i32 = len if len > 0 else 0;
    let h: u32 = dtFnv1a32(p, n, 2166136261u32);
    unsafe {
      let slot: i32 = (h as i32) & this.bucketMask;
      while (this.buckets[slot] >= 0) {
        let id: i32 = this.buckets[slot];
        if (this.hashes[id] == h && this.lens[id] == n) {
          let off: i32 = this.offsets[id];
          let matchOk: bool = true;
          let src = p as u8*;
          for (let i: i32 = 0; i < n; i += 1) {
            if (this.bytes[off + i] != src[i]) {
              matchOk = false;
              break;
            }
          }
          if (matchOk) return id;
        }
        slot = (slot + 1) & this.bucketMask;
      }
      if (this.count >= this.cap) {
        let nc: i32 = this.cap * 2;
        let no = alloc((nc as usize) * 4) as i32*;
        let nl = alloc((nc as usize) * 4) as i32*;
        let nh = alloc((nc as usize) * 4) as u32*;
        for (let i: i32 = 0; i < this.count; i += 1) {
          no[i] = this.offsets[i];
          nl[i] = this.lens[i];
          nh[i] = this.hashes[i];
        }
        this.offsets = no;
        this.lens = nl;
        this.hashes = nh;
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
      if ((this.count + 1) * 2 > this.bucketMask + 1) {
        this.rehash((this.bucketMask + 1) * 2);
      }
      let off: i32 = this.byteLen;
      if (p != 0 && n > 0) {
        let src = p as u8*;
        for (let i: i32 = 0; i < n; i += 1) this.bytes[off + i] = src[i];
      }
      this.bytes[off + n] = 0u8;
      this.byteLen = off + n + 1;
      let id: i32 = this.count;
      this.offsets[id] = off;
      this.lens[id] = n;
      this.hashes[id] = h;
      this.count = id + 1;
      let ins: i32 = (h as i32) & this.bucketMask;
      while (this.buckets[ins] >= 0) ins = (ins + 1) & this.bucketMask;
      this.buckets[ins] = id;
      return id;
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
}

class DtDiagBuf {
  count: i32;
  cap: i32;
  codes: i32*;
  nodeA: i32*;
  nodeB: i32*;
  msgIds: i32*;
  interner: DtStringInterner;

  constructor(interner: DtStringInterner, initCap: i32) {
    let c: i32 = initCap if initCap >= 8 else 16;
    this.count = 0;
    this.cap = c;
    this.interner = interner;
    unsafe {
      this.codes = alloc((c as usize) * 4) as i32*;
      this.nodeA = alloc((c as usize) * 4) as i32*;
      this.nodeB = alloc((c as usize) * 4) as i32*;
      this.msgIds = alloc((c as usize) * 4) as i32*;
    }
  }

  emit(code: i32, a: i32, b: i32, msgPtr: usize, msgLen: i32): void {
    unsafe {
      if (this.count >= this.cap) {
        let nc: i32 = this.cap * 2;
        let nco = alloc((nc as usize) * 4) as i32*;
        let na = alloc((nc as usize) * 4) as i32*;
        let nb = alloc((nc as usize) * 4) as i32*;
        let nm = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.count; i += 1) {
          nco[i] = this.codes[i];
          na[i] = this.nodeA[i];
          nb[i] = this.nodeB[i];
          nm[i] = this.msgIds[i];
        }
        this.codes = nco;
        this.nodeA = na;
        this.nodeB = nb;
        this.msgIds = nm;
        this.cap = nc;
      }
      let idx: i32 = this.count;
      this.codes[idx] = code;
      this.nodeA[idx] = a;
      this.nodeB[idx] = b;
      this.msgIds[idx] = this.interner.intern(msgPtr, msgLen);
      this.count = idx + 1;
    }
  }
}

// ============================================================================
// 1. 18-Domain N-Ary Digital Thread Alignment Hypergraph
// ============================================================================

export class DigitalThreadHypergraph {
  data: i32*;
  count: i32;
  capacity: i32;
  conflictReasonIds: i32*;
  interner: DtStringInterner;

  // Dynamic domains >= MAX_THREAD_DOMAINS (18)
  dynDomCount: i32;
  dynDomCap: i32;
  dynDomNameIds: i32*;

  // Sparse overflow bindings for dynamic domains >= 18
  ovfCount: i32;
  ovfCap: i32;
  ovfSlots: i32*;
  ovfDomains: i32*;
  ovfNodes: i32*;

  constructor(initialCap: i32) {
    let cap: i32 = initialCap if initialCap >= 8 else 32;
    this.count = 0;
    this.capacity = cap;
    this.interner = new DtStringInterner(64, 2048);
    this.dynDomCount = 0;
    this.dynDomCap = 16;
    this.ovfCount = 0;
    this.ovfCap = 32;
    unsafe {
      this.data = alloc(((cap * THREAD_STRIDE) as usize) * 4) as i32*;
      this.conflictReasonIds = alloc((cap as usize) * 4) as i32*;
      for (let i: i32 = 0; i < cap; i += 1) this.conflictReasonIds[i] = -1;
      this.dynDomNameIds = alloc((this.dynDomCap as usize) * 4) as i32*;
      this.ovfSlots = alloc((this.ovfCap as usize) * 4) as i32*;
      this.ovfDomains = alloc((this.ovfCap as usize) * 4) as i32*;
      this.ovfNodes = alloc((this.ovfCap as usize) * 4) as i32*;
    }
  }

  static create(initialCap: i32): DigitalThreadHypergraph {
    return new DigitalThreadHypergraph(initialCap);
  }

  private ensureCap(): void {
    if (this.count < this.capacity) return;
    let nc: i32 = this.capacity * 2;
    unsafe {
      let nd = alloc(((nc * THREAD_STRIDE) as usize) * 4) as i32*;
      let cr = alloc((nc as usize) * 4) as i32*;
      let words: i32 = this.count * THREAD_STRIDE;
      for (let i: i32 = 0; i < words; i += 1) nd[i] = this.data[i];
      for (let i: i32 = 0; i < this.count; i += 1) cr[i] = this.conflictReasonIds[i];
      for (let i: i32 = this.count; i < nc; i += 1) cr[i] = -1;
      this.data = nd;
      this.conflictReasonIds = cr;
    }
    this.capacity = nc;
  }

  private lowerNameIntern(namePtr: usize, nameLen: i32): i32 {
    let buf = new ByteBuffer((nameLen + 1) as isize);
    unsafe {
      let s = namePtr as u8*;
      for (let i: i32 = 0; i < nameLen; i += 1) {
        buf.writeByte(dtAsciiLower(s[i] as i32));
      }
    }
    return this.interner.intern(buf.data as usize, buf.len as i32);
  }

  getDomainId(namePtr: usize, nameLen: i32): i32 {
    if (namePtr == 0 || nameLen <= 0) return -1;
    unsafe {
      if (dtEqAsciiCI(namePtr, nameLen, "sysml2" as u8*, 6) ||
          dtEqAsciiCI(namePtr, nameLen, "sysml" as u8*, 5) ||
          dtEqAsciiCI(namePtr, nameLen, "kerml" as u8*, 5)) return ThreadDomain.SysML2 as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "modelica" as u8*, 8)) return ThreadDomain.Modelica as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "cad" as u8*, 3) ||
          dtEqAsciiCI(namePtr, nameLen, "step" as u8*, 4) ||
          dtEqAsciiCI(namePtr, nameLen, "scad" as u8*, 4)) return ThreadDomain.CAD as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "requirements" as u8*, 12) ||
          dtEqAsciiCI(namePtr, nameLen, "reqif" as u8*, 5)) return ThreadDomain.Requirements as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "fea" as u8*, 3)) return ThreadDomain.FEA as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "cfd" as u8*, 3)) return ThreadDomain.CFD as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "bom" as u8*, 3)) return ThreadDomain.BOM as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "fmu" as u8*, 3) ||
          dtEqAsciiCI(namePtr, nameLen, "fmi3" as u8*, 4) ||
          dtEqAsciiCI(namePtr, nameLen, "fmi" as u8*, 3)) return ThreadDomain.FMU as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "gdt" as u8*, 3) ||
          dtEqAsciiCI(namePtr, nameLen, "qif" as u8*, 3)) return ThreadDomain.GDT as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "telemetry" as u8*, 9)) return ThreadDomain.Telemetry as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "safety" as u8*, 6)) return ThreadDomain.Safety as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "surrogate" as u8*, 9)) return ThreadDomain.Surrogate as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "manufacturing" as u8*, 13)) return ThreadDomain.Manufacturing as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "costcarbon" as u8*, 10)) return ThreadDomain.CostCarbon as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "verification" as u8*, 12)) return ThreadDomain.Verification as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "software" as u8*, 8)) return ThreadDomain.Software as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "powerrms" as u8*, 8) ||
          dtEqAsciiCI(namePtr, nameLen, "psse" as u8*, 4) ||
          dtEqAsciiCI(namePtr, nameLen, "powerfactory" as u8*, 12)) return ThreadDomain.PowerRMS as i32;
      if (dtEqAsciiCI(namePtr, nameLen, "poweremt" as u8*, 8) ||
          dtEqAsciiCI(namePtr, nameLen, "pscad" as u8*, 5)) return ThreadDomain.PowerEMT as i32;
    }
    let keyId: i32 = this.lowerNameIntern(namePtr, nameLen);
    unsafe {
      for (let i: i32 = 0; i < this.dynDomCount; i += 1) {
        if (this.dynDomNameIds[i] == keyId) return MAX_THREAD_DOMAINS + i;
      }
    }
    return -1;
  }

  resolveOrRegisterDomain(namePtr: usize, nameLen: i32): i32 {
    let existing: i32 = this.getDomainId(namePtr, nameLen);
    if (existing >= 0) return existing;
    if (namePtr == 0 || nameLen <= 0) return -1;
    let keyId: i32 = this.lowerNameIntern(namePtr, nameLen);
    unsafe {
      if (this.dynDomCount >= this.dynDomCap) {
        let nc: i32 = this.dynDomCap * 2;
        let nn = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.dynDomCount; i += 1) nn[i] = this.dynDomNameIds[i];
        this.dynDomNameIds = nn;
        this.dynDomCap = nc;
      }
      let idx: i32 = this.dynDomCount;
      this.dynDomNameIds[idx] = keyId;
      this.dynDomCount = idx + 1;
      return MAX_THREAD_DOMAINS + idx;
    }
  }

  getDomainName(domainId: i32, outLenPtr: usize): usize {
    let lit: u8* = 0 as u8*;
    unsafe {
      if (domainId == (ThreadDomain.SysML2 as i32)) lit = "sysml2" as u8*;
      else if (domainId == (ThreadDomain.Modelica as i32)) lit = "modelica" as u8*;
      else if (domainId == (ThreadDomain.CAD as i32)) lit = "cad" as u8*;
      else if (domainId == (ThreadDomain.Requirements as i32)) lit = "requirements" as u8*;
      else if (domainId == (ThreadDomain.FEA as i32)) lit = "fea" as u8*;
      else if (domainId == (ThreadDomain.CFD as i32)) lit = "cfd" as u8*;
      else if (domainId == (ThreadDomain.BOM as i32)) lit = "bom" as u8*;
      else if (domainId == (ThreadDomain.FMU as i32)) lit = "fmu" as u8*;
      else if (domainId == (ThreadDomain.GDT as i32)) lit = "gdt" as u8*;
      else if (domainId == (ThreadDomain.Telemetry as i32)) lit = "telemetry" as u8*;
      else if (domainId == (ThreadDomain.Safety as i32)) lit = "safety" as u8*;
      else if (domainId == (ThreadDomain.Surrogate as i32)) lit = "surrogate" as u8*;
      else if (domainId == (ThreadDomain.Manufacturing as i32)) lit = "manufacturing" as u8*;
      else if (domainId == (ThreadDomain.CostCarbon as i32)) lit = "costcarbon" as u8*;
      else if (domainId == (ThreadDomain.Verification as i32)) lit = "verification" as u8*;
      else if (domainId == (ThreadDomain.Software as i32)) lit = "software" as u8*;
      else if (domainId == (ThreadDomain.PowerRMS as i32)) lit = "powerrms" as u8*;
      else if (domainId == (ThreadDomain.PowerEMT as i32)) lit = "poweremt" as u8*;
      if ((lit as usize) != 0) {
        if (outLenPtr != 0) (outLenPtr as i32*)[0] = dtCStrLen(lit);
        return lit as usize;
      }
      let dynIdx: i32 = domainId - MAX_THREAD_DOMAINS;
      if (dynIdx >= 0 && dynIdx < this.dynDomCount) {
        let nameId: i32 = this.dynDomNameIds[dynIdx];
        if (outLenPtr != 0) (outLenPtr as i32*)[0] = this.interner.getLen(nameId);
        return this.interner.getPtr(nameId);
      }
      if (outLenPtr != 0) (outLenPtr as i32*)[0] = 0;
      return 0;
    }
  }

  getThreadCount(): i32 {
    return this.count;
  }

  createThread(threadId: i32, branchId: i32, relation: i32): i32 {
    this.ensureCap();
    let slot: i32 = this.count;
    let base: i32 = slot * THREAD_STRIDE;
    unsafe {
      this.data[base + THREAD_FIELD_ID] = threadId;
      this.data[base + THREAD_FIELD_MASK] = 0;
      this.data[base + THREAD_FIELD_STATUS] = THREAD_STATUS_SYNCED;
      this.data[base + THREAD_FIELD_REVISION] = 1;
      this.data[base + THREAD_FIELD_RELATION] = relation;
      this.data[base + THREAD_FIELD_BRANCH] = branchId;
      for (let d: i32 = 0; d < MAX_THREAD_DOMAINS; d += 1) {
        this.data[base + THREAD_HEADER_WORDS + d] = -1;
      }
      this.conflictReasonIds[slot] = -1;
    }
    this.count = slot + 1;
    return slot;
  }

  findThreadSlot(threadId: i32): i32 {
    unsafe {
      for (let s: i32 = 0; s < this.count; s += 1) {
        if (this.data[s * THREAD_STRIDE + THREAD_FIELD_ID] == threadId) return s;
      }
    }
    return -1;
  }

  bindDomainNode(slot: i32, domainId: i32, nodeId: i32): bool {
    if (slot < 0 || slot >= this.count || domainId < 0 || nodeId < 0) return false;
    let base: i32 = slot * THREAD_STRIDE;
    unsafe {
      if (domainId < MAX_THREAD_DOMAINS) {
        this.data[base + THREAD_HEADER_WORDS + domainId] = nodeId;
        this.data[base + THREAD_FIELD_MASK] = this.data[base + THREAD_FIELD_MASK] | (1 << domainId);
        return true;
      }
      for (let i: i32 = 0; i < this.ovfCount; i += 1) {
        if (this.ovfSlots[i] == slot && this.ovfDomains[i] == domainId) {
          this.ovfNodes[i] = nodeId;
          return true;
        }
      }
      if (this.ovfCount >= this.ovfCap) {
        let nc: i32 = this.ovfCap * 2;
        let ns = alloc((nc as usize) * 4) as i32*;
        let nd = alloc((nc as usize) * 4) as i32*;
        let nn = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.ovfCount; i += 1) {
          ns[i] = this.ovfSlots[i];
          nd[i] = this.ovfDomains[i];
          nn[i] = this.ovfNodes[i];
        }
        this.ovfSlots = ns;
        this.ovfDomains = nd;
        this.ovfNodes = nn;
        this.ovfCap = nc;
      }
      let idx: i32 = this.ovfCount;
      this.ovfSlots[idx] = slot;
      this.ovfDomains[idx] = domainId;
      this.ovfNodes[idx] = nodeId;
      this.ovfCount = idx + 1;
      return true;
    }
  }

  getDomainNode(slot: i32, domainId: i32): i32 {
    if (slot < 0 || slot >= this.count || domainId < 0) return -1;
    unsafe {
      if (domainId < MAX_THREAD_DOMAINS) {
        return this.data[slot * THREAD_STRIDE + THREAD_HEADER_WORDS + domainId];
      }
      for (let i: i32 = 0; i < this.ovfCount; i += 1) {
        if (this.ovfSlots[i] == slot && this.ovfDomains[i] == domainId) {
          return this.ovfNodes[i];
        }
      }
    }
    return -1;
  }

  getThreadId(slot: i32): i32 {
    if (slot < 0 || slot >= this.count) return -1;
    unsafe { return this.data[slot * THREAD_STRIDE + THREAD_FIELD_ID]; }
  }

  getDomainMask(slot: i32): i32 {
    if (slot < 0 || slot >= this.count) return 0;
    unsafe { return this.data[slot * THREAD_STRIDE + THREAD_FIELD_MASK]; }
  }

  getStatus(slot: i32): i32 {
    if (slot < 0 || slot >= this.count) return 0;
    unsafe { return this.data[slot * THREAD_STRIDE + THREAD_FIELD_STATUS]; }
  }

  getRevision(slot: i32): i32 {
    if (slot < 0 || slot >= this.count) return 0;
    unsafe { return this.data[slot * THREAD_STRIDE + THREAD_FIELD_REVISION]; }
  }

  getRelation(slot: i32): i32 {
    if (slot < 0 || slot >= this.count) return 0;
    unsafe { return this.data[slot * THREAD_STRIDE + THREAD_FIELD_RELATION]; }
  }

  getBranchId(slot: i32): i32 {
    if (slot < 0 || slot >= this.count) return 0;
    unsafe { return this.data[slot * THREAD_STRIDE + THREAD_FIELD_BRANCH]; }
  }

  activeDomainCount(slot: i32): i32 {
    if (slot < 0 || slot >= this.count) return 0;
    let cnt: i32 = dtPopcount32(this.getDomainMask(slot));
    unsafe {
      for (let i: i32 = 0; i < this.ovfCount; i += 1) {
        if (this.ovfSlots[i] == slot) cnt += 1;
      }
    }
    return cnt;
  }

  markStale(slot: i32): void {
    if (slot < 0 || slot >= this.count) return;
    let base: i32 = slot * THREAD_STRIDE;
    unsafe {
      let st: i32 = this.data[base + THREAD_FIELD_STATUS];
      if ((st & THREAD_STATUS_REMOVED) != 0) return;
      st = (st & (~THREAD_STATUS_SYNCED)) | THREAD_STATUS_STALE;
      this.data[base + THREAD_FIELD_STATUS] = st;
      this.data[base + THREAD_FIELD_REVISION] = this.data[base + THREAD_FIELD_REVISION] + 1;
    }
  }

  markConflict(slot: i32, reasonPtr: usize, reasonLen: i32): void {
    if (slot < 0 || slot >= this.count) return;
    let base: i32 = slot * THREAD_STRIDE;
    unsafe {
      let st: i32 = this.data[base + THREAD_FIELD_STATUS];
      if ((st & THREAD_STATUS_REMOVED) != 0) return;
      st = (st & (~THREAD_STATUS_SYNCED)) | THREAD_STATUS_CONFLICT;
      this.data[base + THREAD_FIELD_STATUS] = st;
      this.data[base + THREAD_FIELD_REVISION] = this.data[base + THREAD_FIELD_REVISION] + 1;
      if (reasonPtr != 0 && reasonLen > 0) {
        this.conflictReasonIds[slot] = this.interner.intern(reasonPtr, reasonLen);
      }
    }
  }

  clearConflictAndSync(slot: i32): void {
    if (slot < 0 || slot >= this.count) return;
    let base: i32 = slot * THREAD_STRIDE;
    unsafe {
      let st: i32 = this.data[base + THREAD_FIELD_STATUS];
      if ((st & THREAD_STATUS_REMOVED) != 0) return;
      this.data[base + THREAD_FIELD_STATUS] = THREAD_STATUS_SYNCED;
      this.data[base + THREAD_FIELD_REVISION] = this.data[base + THREAD_FIELD_REVISION] + 1;
      this.conflictReasonIds[slot] = -1;
    }
  }

  markRemoved(slot: i32): void {
    if (slot < 0 || slot >= this.count) return;
    let base: i32 = slot * THREAD_STRIDE;
    unsafe {
      this.data[base + THREAD_FIELD_STATUS] = THREAD_STATUS_REMOVED;
      this.data[base + THREAD_FIELD_REVISION] = this.data[base + THREAD_FIELD_REVISION] + 1;
    }
  }

  getConflictReason(slot: i32, outLenPtr: usize): usize {
    unsafe {
      if (slot < 0 || slot >= this.count || this.conflictReasonIds[slot] < 0) {
        if (outLenPtr != 0) (outLenPtr as i32*)[0] = 0;
        return 0;
      }
      let id: i32 = this.conflictReasonIds[slot];
      if (outLenPtr != 0) (outLenPtr as i32*)[0] = this.interner.getLen(id);
      return this.interner.getPtr(id);
    }
  }

  isSynced(slot: i32): bool { return (this.getStatus(slot) & THREAD_STATUS_SYNCED) != 0; }
  isStale(slot: i32): bool { return (this.getStatus(slot) & THREAD_STATUS_STALE) != 0; }
  isConflicted(slot: i32): bool { return (this.getStatus(slot) & THREAD_STATUS_CONFLICT) != 0; }
  isRemoved(slot: i32): bool { return (this.getStatus(slot) & THREAD_STATUS_REMOVED) != 0; }

  staleCount(): i32 {
    let c: i32 = 0;
    for (let s: i32 = 0; s < this.count; s += 1) {
      if (this.isStale(s) && !this.isRemoved(s)) c += 1;
    }
    return c;
  }

  conflictCount(): i32 {
    let c: i32 = 0;
    for (let s: i32 = 0; s < this.count; s += 1) {
      if (this.isConflicted(s) && !this.isRemoved(s)) c += 1;
    }
    return c;
  }

  private slotsShareBinding(slotA: i32, slotB: i32): bool {
    let baseA: i32 = slotA * THREAD_STRIDE;
    let baseB: i32 = slotB * THREAD_STRIDE;
    unsafe {
      let common: i32 = this.data[baseA + THREAD_FIELD_MASK] & this.data[baseB + THREAD_FIELD_MASK];
      if (common != 0) {
        for (let d: i32 = 0; d < MAX_THREAD_DOMAINS; d += 1) {
          if ((common & (1 << d)) != 0) {
            if (this.data[baseA + THREAD_HEADER_WORDS + d] == this.data[baseB + THREAD_HEADER_WORDS + d]) {
              return true;
            }
          }
        }
      }
      for (let i: i32 = 0; i < this.ovfCount; i += 1) {
        if (this.ovfSlots[i] != slotA) continue;
        let dom: i32 = this.ovfDomains[i];
        let node: i32 = this.ovfNodes[i];
        for (let j: i32 = 0; j < this.ovfCount; j += 1) {
          if (this.ovfSlots[j] == slotB && this.ovfDomains[j] == dom && this.ovfNodes[j] == node) {
            return true;
          }
        }
      }
    }
    return false;
  }

  // BFS collecting all hyperedge slots transitively reachable from `(domainId, nodeId)`.
  @alloc(ManualScratch)
  blastRadius(domainId: i32, nodeId: i32, outSlots: i32*, maxOut: i32): i32 {
    if (this.count <= 0 || domainId < 0 || nodeId < 0 || maxOut <= 0) return 0;
    let savedOff: usize = scratchMark();
    let cnt: i32 = 0;
    unsafe {
      let visited = scratchAlloc((this.count as usize) * 4) as i32*;
      let queue = scratchAlloc((this.count as usize) * 4) as i32*;
      for (let i: i32 = 0; i < this.count; i += 1) visited[i] = 0;
      let head: i32 = 0;
      let tail: i32 = 0;
      for (let s: i32 = 0; s < this.count; s += 1) {
        if (this.isRemoved(s)) continue;
        if (this.getDomainNode(s, domainId) == nodeId) {
          visited[s] = 1;
          queue[tail] = s;
          tail += 1;
        }
      }
      while (head < tail) {
        let cur: i32 = queue[head];
        head += 1;
        if ((outSlots as usize) != 0 && cnt < maxOut) outSlots[cnt] = cur;
        cnt += 1;
        for (let nxt: i32 = 0; nxt < this.count; nxt += 1) {
          if (visited[nxt] != 0 || this.isRemoved(nxt)) continue;
          if (this.slotsShareBinding(cur, nxt)) {
            visited[nxt] = 1;
            queue[tail] = nxt;
            tail += 1;
          }
        }
      }
    }
    scratchReset(savedOff);
    return cnt;
  }

  // Marks every hyperedge reachable from `(domainId, nodeId)` as STALE and increments revision.
  @alloc(ManualScratch)
  propagateStaleFromNode(domainId: i32, nodeId: i32): i32 {
    if (this.count <= 0) return 0;
    let savedOff: usize = scratchMark();
    let affected: i32 = 0;
    unsafe {
      let outSlots = scratchAlloc((this.count as usize) * 4) as i32*;
      affected = this.blastRadius(domainId, nodeId, outSlots, this.count);
      for (let i: i32 = 0; i < affected; i += 1) {
        this.markStale(outSlots[i]);
      }
    }
    scratchReset(savedOff);
    return affected;
  }

  toJson(outBuf: ByteBuffer): void {
    unsafe {
      outBuf.writeString("{\"threads\":[" as u8*);
      for (let s: i32 = 0; s < this.count; s += 1) {
        if (s > 0) outBuf.writeByte(44);
        outBuf.writeString("{\"id\":" as u8*);
        outBuf.writeDecimalI32(this.getThreadId(s));
        outBuf.writeString(",\"mask\":" as u8*);
        outBuf.writeDecimalI32(this.getDomainMask(s));
        outBuf.writeString(",\"status\":" as u8*);
        outBuf.writeDecimalI32(this.getStatus(s));
        outBuf.writeString(",\"rev\":" as u8*);
        outBuf.writeDecimalI32(this.getRevision(s));
        outBuf.writeString(",\"rel\":" as u8*);
        outBuf.writeDecimalI32(this.getRelation(s));
        outBuf.writeString(",\"branch\":" as u8*);
        outBuf.writeDecimalI32(this.getBranchId(s));
        outBuf.writeString(",\"bindings\":{" as u8*);
        let firstB: bool = true;
        for (let d: i32 = 0; d < MAX_THREAD_DOMAINS; d += 1) {
          let nid: i32 = this.data[s * THREAD_STRIDE + THREAD_HEADER_WORDS + d];
          if (nid < 0) continue;
          if (!firstB) outBuf.writeByte(44);
          firstB = false;
          let lenBox: i32 = 0;
          let nPtr: usize = this.getDomainName(d, (0 as usize));
          let lit: u8* = nPtr as u8*;
          lenBox = dtCStrLen(lit);
          outBuf.writeByte(34);
          dtBufWriteSlice(outBuf, nPtr, lenBox);
          outBuf.writeString("\":" as u8*);
          outBuf.writeDecimalI32(nid);
        }
        outBuf.writeString("}}" as u8*);
      }
      outBuf.writeString("]}" as u8*);
    }
  }
}

// ============================================================================
// 2. Polyglot Graph, TGG Pattern Engine, & Correspondence Coordinator
// ============================================================================

export struct NumPropResult {
  found: bool;
  val: f64;
}

export class PolyglotGraph {
  interner: DtStringInterner;
  nodeCount: i32;
  nodeCap: i32;
  nodeNames: i32*;
  nodeKinds: i32*;
  nodeTypeSpecs: i32*;
  propStarts: i32*;
  propCounts: i32*;

  propCount: i32;
  propCap: i32;
  propKeys: i32*;
  propIsNum: i32*;
  propNumVals: f64*;
  propStrVals: i32*;

  constructor() {
    this.interner = new DtStringInterner(128, 8192);
    this.nodeCount = 0;
    this.nodeCap = 64;
    this.propCount = 0;
    this.propCap = 128;
    unsafe {
      this.nodeNames = alloc((this.nodeCap as usize) * 4) as i32*;
      this.nodeKinds = alloc((this.nodeCap as usize) * 4) as i32*;
      this.nodeTypeSpecs = alloc((this.nodeCap as usize) * 4) as i32*;
      this.propStarts = alloc((this.nodeCap as usize) * 4) as i32*;
      this.propCounts = alloc((this.nodeCap as usize) * 4) as i32*;
      this.propKeys = alloc((this.propCap as usize) * 4) as i32*;
      this.propIsNum = alloc((this.propCap as usize) * 4) as i32*;
      this.propNumVals = alloc((this.propCap as usize) * 8) as f64*;
      this.propStrVals = alloc((this.propCap as usize) * 4) as i32*;
    }
  }

  static create(): PolyglotGraph {
    return new PolyglotGraph();
  }

  intern(p: usize, len: i32): i32 {
    return this.interner.intern(p, len);
  }

  addNode(
    namePtr: usize,
    nameLen: i32,
    kindPtr: usize,
    kindLen: i32,
    typeSpecPtr: usize,
    typeSpecLen: i32
  ): i32 {
    unsafe {
      if (this.nodeCount >= this.nodeCap) {
        let nc: i32 = this.nodeCap * 2;
        let nn = alloc((nc as usize) * 4) as i32*;
        let nk = alloc((nc as usize) * 4) as i32*;
        let nt = alloc((nc as usize) * 4) as i32*;
        let nps = alloc((nc as usize) * 4) as i32*;
        let npc = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.nodeCount; i += 1) {
          nn[i] = this.nodeNames[i];
          nk[i] = this.nodeKinds[i];
          nt[i] = this.nodeTypeSpecs[i];
          nps[i] = this.propStarts[i];
          npc[i] = this.propCounts[i];
        }
        this.nodeNames = nn;
        this.nodeKinds = nk;
        this.nodeTypeSpecs = nt;
        this.propStarts = nps;
        this.propCounts = npc;
        this.nodeCap = nc;
      }
      let id: i32 = this.nodeCount;
      this.nodeNames[id] = this.intern(namePtr, nameLen);
      this.nodeKinds[id] = this.intern(kindPtr, kindLen) if (kindPtr != 0 && kindLen > 0) else -1;
      this.nodeTypeSpecs[id] = this.intern(typeSpecPtr, typeSpecLen) if (typeSpecPtr != 0 && typeSpecLen > 0) else -1;
      this.propStarts[id] = this.propCount;
      this.propCounts[id] = 0;
      this.nodeCount = id + 1;
      return id;
    }
  }

  private ensurePropCap(): void {
    if (this.propCount < this.propCap) return;
    let nc: i32 = this.propCap * 2;
    unsafe {
      let nk = alloc((nc as usize) * 4) as i32*;
      let ni = alloc((nc as usize) * 4) as i32*;
      let nn = alloc((nc as usize) * 8) as f64*;
      let ns = alloc((nc as usize) * 4) as i32*;
      for (let i: i32 = 0; i < this.propCount; i += 1) {
        nk[i] = this.propKeys[i];
        ni[i] = this.propIsNum[i];
        nn[i] = this.propNumVals[i];
        ns[i] = this.propStrVals[i];
      }
      this.propKeys = nk;
      this.propIsNum = ni;
      this.propNumVals = nn;
      this.propStrVals = ns;
    }
    this.propCap = nc;
  }

  setNumProp(nodeId: i32, keyPtr: usize, keyLen: i32, val: f64): void {
    if (nodeId < 0 || nodeId >= this.nodeCount) return;
    let keyId: i32 = this.intern(keyPtr, keyLen);
    unsafe {
      let start: i32 = this.propStarts[nodeId];
      let cnt: i32 = this.propCounts[nodeId];
      for (let i: i32 = 0; i < cnt; i += 1) {
        if (this.propKeys[start + i] == keyId) {
          this.propIsNum[start + i] = 1;
          this.propNumVals[start + i] = val;
          return;
        }
      }
      this.ensurePropCap();
      if (start + cnt == this.propCount) {
        let pid: i32 = this.propCount;
        this.propKeys[pid] = keyId;
        this.propIsNum[pid] = 1;
        this.propNumVals[pid] = val;
        this.propStrVals[pid] = -1;
        this.propCount = pid + 1;
        this.propCounts[nodeId] = cnt + 1;
      } else {
        let newStart: i32 = this.propCount;
        for (let i: i32 = 0; i < cnt; i += 1) {
          this.ensurePropCap();
          let dst: i32 = this.propCount;
          this.propKeys[dst] = this.propKeys[start + i];
          this.propIsNum[dst] = this.propIsNum[start + i];
          this.propNumVals[dst] = this.propNumVals[start + i];
          this.propStrVals[dst] = this.propStrVals[start + i];
          this.propCount = dst + 1;
        }
        this.ensurePropCap();
        let dstNew: i32 = this.propCount;
        this.propKeys[dstNew] = keyId;
        this.propIsNum[dstNew] = 1;
        this.propNumVals[dstNew] = val;
        this.propStrVals[dstNew] = -1;
        this.propCount = dstNew + 1;
        this.propStarts[nodeId] = newStart;
        this.propCounts[nodeId] = cnt + 1;
      }
    }
  }

  getNumProp(nodeId: i32, keyId: i32): NumPropResult {
    if (nodeId < 0 || nodeId >= this.nodeCount) return NumPropResult { found: false, val: 0.0 };
    unsafe {
      let start: i32 = this.propStarts[nodeId];
      let cnt: i32 = this.propCounts[nodeId];
      for (let i: i32 = 0; i < cnt; i += 1) {
        if (this.propKeys[start + i] == keyId && this.propIsNum[start + i] != 0) {
          return NumPropResult { found: true, val: this.propNumVals[start + i] };
        }
      }
    }
    return NumPropResult { found: false, val: 0.0 };
  }
}

export class TggPatternEngine {
  graph: PolyglotGraph;
  ruleCount: i32;
  ruleCap: i32;
  ruleNames: i32*;
  srcKinds: i32*;
  tgtKinds: i32*;
  srcPropKeys: i32*;
  tgtPropKeys: i32*;
  scales: f64*;
  offsets: f64*;
  priorities: i32*;
  leakedFlags: i32*;

  constructor(graph: PolyglotGraph) {
    this.graph = graph;
    this.ruleCount = 0;
    this.ruleCap = 32;
    unsafe {
      this.ruleNames = alloc((this.ruleCap as usize) * 4) as i32*;
      this.srcKinds = alloc((this.ruleCap as usize) * 4) as i32*;
      this.tgtKinds = alloc((this.ruleCap as usize) * 4) as i32*;
      this.srcPropKeys = alloc((this.ruleCap as usize) * 4) as i32*;
      this.tgtPropKeys = alloc((this.ruleCap as usize) * 4) as i32*;
      this.scales = alloc((this.ruleCap as usize) * 8) as f64*;
      this.offsets = alloc((this.ruleCap as usize) * 8) as f64*;
      this.priorities = alloc((this.ruleCap as usize) * 4) as i32*;
      this.leakedFlags = alloc((this.ruleCap as usize) * 4) as i32*;
    }
  }

  static create(graph: PolyglotGraph): TggPatternEngine {
    return new TggPatternEngine(graph);
  }

  addAffineRule(
    ruleNamePtr: usize,
    ruleNameLen: i32,
    srcKindPtr: usize,
    srcKindLen: i32,
    tgtKindPtr: usize,
    tgtKindLen: i32,
    srcPropPtr: usize,
    srcPropLen: i32,
    tgtPropPtr: usize,
    tgtPropLen: i32,
    scale: f64,
    offset: f64,
    priority: i32
  ): i32 {
    unsafe {
      if (this.ruleCount >= this.ruleCap) {
        let nc: i32 = this.ruleCap * 2;
        let nr = alloc((nc as usize) * 4) as i32*;
        let nsk = alloc((nc as usize) * 4) as i32*;
        let ntk = alloc((nc as usize) * 4) as i32*;
        let nsp = alloc((nc as usize) * 4) as i32*;
        let ntp = alloc((nc as usize) * 4) as i32*;
        let nsc = alloc((nc as usize) * 8) as f64*;
        let nof = alloc((nc as usize) * 8) as f64*;
        let npr = alloc((nc as usize) * 4) as i32*;
        let nlk = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.ruleCount; i += 1) {
          nr[i] = this.ruleNames[i];
          nsk[i] = this.srcKinds[i];
          ntk[i] = this.tgtKinds[i];
          nsp[i] = this.srcPropKeys[i];
          ntp[i] = this.tgtPropKeys[i];
          nsc[i] = this.scales[i];
          nof[i] = this.offsets[i];
          npr[i] = this.priorities[i];
          nlk[i] = this.leakedFlags[i];
        }
        this.ruleNames = nr;
        this.srcKinds = nsk;
        this.tgtKinds = ntk;
        this.srcPropKeys = nsp;
        this.tgtPropKeys = ntp;
        this.scales = nsc;
        this.offsets = nof;
        this.priorities = npr;
        this.leakedFlags = nlk;
        this.ruleCap = nc;
      }
      let id: i32 = this.ruleCount;
      let g = this.graph;
      this.ruleNames[id] = g.intern(ruleNamePtr, ruleNameLen);
      this.srcKinds[id] = g.intern(srcKindPtr, srcKindLen);
      this.tgtKinds[id] = g.intern(tgtKindPtr, tgtKindLen);
      this.srcPropKeys[id] = g.intern(srcPropPtr, srcPropLen);
      this.tgtPropKeys[id] = g.intern(tgtPropPtr, tgtPropLen);
      this.scales[id] = scale;
      this.offsets[id] = offset;
      this.priorities[id] = priority;
      this.leakedFlags[id] = 1 if abs(scale) < 1.0e-15 else 0;
      this.ruleCount = id + 1;
      return id;
    }
  }

  leakedRuleCount(): i32 {
    let c: i32 = 0;
    unsafe {
      for (let i: i32 = 0; i < this.ruleCount; i += 1) {
        if (this.leakedFlags[i] != 0) c += 1;
      }
    }
    return c;
  }

  evaluateForward(srcNode: i32): i32 {
    let g = this.graph;
    if (srcNode < 0 || srcNode >= g.nodeCount) return -1;
    let bestRule: i32 = -1;
    let bestPri: i32 = -2147483647;
    unsafe {
      let sKind: i32 = g.nodeKinds[srcNode];
      for (let r: i32 = 0; r < this.ruleCount; r += 1) {
        if (this.srcKinds[r] == sKind && this.priorities[r] > bestPri) {
          bestPri = this.priorities[r];
          bestRule = r;
        }
      }
      if (bestRule < 0) return -1;
      let nameId: i32 = g.nodeNames[srcNode];
      let tgtKindId: i32 = this.tgtKinds[bestRule];
      let tgtNode: i32 = g.addNode(
        g.interner.getPtr(nameId),
        g.interner.getLen(nameId),
        g.interner.getPtr(tgtKindId),
        g.interner.getLen(tgtKindId),
        0,
        0
      );
      let srcProp: NumPropResult = g.getNumProp(srcNode, this.srcPropKeys[bestRule]);
      if (srcProp.found) {
        let tgtVal: f64 = this.scales[bestRule] * srcProp.val + this.offsets[bestRule];
        let tk: i32 = this.tgtPropKeys[bestRule];
        g.setNumProp(tgtNode, g.interner.getPtr(tk), g.interner.getLen(tk), tgtVal);
      }
      return tgtNode;
    }
  }

  evaluateBackward(tgtNode: i32): i32 {
    let g = this.graph;
    if (tgtNode < 0 || tgtNode >= g.nodeCount) return -1;
    let bestRule: i32 = -1;
    let bestPri: i32 = -2147483647;
    unsafe {
      let tKind: i32 = g.nodeKinds[tgtNode];
      for (let r: i32 = 0; r < this.ruleCount; r += 1) {
        if (this.tgtKinds[r] == tKind && this.priorities[r] > bestPri) {
          bestPri = this.priorities[r];
          bestRule = r;
        }
      }
      if (bestRule < 0 || abs(this.scales[bestRule]) < 1.0e-15) return -1;
      let nameId: i32 = g.nodeNames[tgtNode];
      let srcKindId: i32 = this.srcKinds[bestRule];
      let srcNode: i32 = g.addNode(
        g.interner.getPtr(nameId),
        g.interner.getLen(nameId),
        g.interner.getPtr(srcKindId),
        g.interner.getLen(srcKindId),
        0,
        0
      );
      let tgtProp: NumPropResult = g.getNumProp(tgtNode, this.tgtPropKeys[bestRule]);
      if (tgtProp.found) {
        let srcVal: f64 = (tgtProp.val - this.offsets[bestRule]) / this.scales[bestRule];
        let sk: i32 = this.srcPropKeys[bestRule];
        g.setNumProp(srcNode, g.interner.getPtr(sk), g.interner.getLen(sk), srcVal);
      }
      return srcNode;
    }
  }

  verifyEnvelopeCompliance(
    level: SemanticEnvelopeLevel,
    srcKindPtr: usize,
    srcKindLen: i32,
    srcPropPtr: usize,
    srcPropLen: i32,
    tgtPropPtr: usize,
    tgtPropLen: i32,
    iterations: i32,
    tol: f64
  ): bool {
    if (this.ruleCount <= 0 || this.leakedRuleCount() > 0) return false;
    let g = this.graph;
    let srcPropId: i32 = g.intern(srcPropPtr, srcPropLen);
    let tgtPropId: i32 = g.intern(tgtPropPtr, tgtPropLen);
    let iters: i32 = iterations if iterations > 0 else 50;
    let rngState: i64 = 0x9e3779b9 as i64;
    let rngInc: i64 = 3 as i64;

    for (let i: i32 = 0; i < iters; i += 1) {
      rngState = rngState * (6364136223846793005 as i64) + rngInc;
      let u1: f64 = (((rngState >> (16 as i64)) & (0x7fffffff as i64)) as f64) / 2147483648.0;
      rngState = rngState * (6364136223846793005 as i64) + rngInc;
      let u2: f64 = (((rngState >> (16 as i64)) & (0x7fffffff as i64)) as f64) / 2147483648.0;
      let x0: f64 = 1.0 + 100.0 * u1;
      let fuzzPtr: usize = 0;
      unsafe { fuzzPtr = "fuzz" as usize; }
      let src: i32 = g.addNode(fuzzPtr, 4, srcKindPtr, srcKindLen, 0, 0);
      g.setNumProp(src, srcPropPtr, srcPropLen, x0);

      let fwd: i32 = this.evaluateForward(src);
      if (fwd < 0) return false;
      let bwd: i32 = this.evaluateBackward(fwd);
      if (bwd < 0) return false;
      let xRound: NumPropResult = g.getNumProp(bwd, srcPropId);
      if (!xRound.found || abs(xRound.val - x0) > tol) return false;

      let y0: NumPropResult = g.getNumProp(fwd, tgtPropId);
      if (!y0.found) return false;
      let yPerturbed: f64 = y0.val + (u2 - 0.5) * 10.0;
      g.setNumProp(fwd, tgtPropPtr, tgtPropLen, yPerturbed);
      let bwd2: i32 = this.evaluateBackward(fwd);
      if (bwd2 < 0) return false;
      let fwd2: i32 = this.evaluateForward(bwd2);
      if (fwd2 < 0) return false;
      let yRound: NumPropResult = g.getNumProp(fwd2, tgtPropId);
      if (!yRound.found || abs(yRound.val - yPerturbed) > tol) return false;
    }
    return (level as i32) >= 0;
  }
}

export class CorrespondenceCoordinator {
  interner: DtStringInterner;
  diags: DtDiagBuf;

  nodeCount: i32;
  nodeCap: i32;
  nodeLangs: i32*;
  nodeKinds: i32*;
  nodeNames: i32*;
  nodeNormNames: i32*;
  nodeFiles: i32*;
  nodeRangeMin: f64*;
  nodeRangeMax: f64*;
  nodeHasRange: i32*;

  edgeCount: i32;
  edgeCap: i32;
  edgeFrom: i32*;
  edgeTo: i32*;
  edgeRuleIds: i32*;
  edgeConfidence: f64*;

  constructor() {
    this.interner = new DtStringInterner(256, 16384);
    this.diags = new DtDiagBuf(this.interner, 32);
    this.nodeCount = 0;
    this.nodeCap = 64;
    this.edgeCount = 0;
    this.edgeCap = 128;
    unsafe {
      this.nodeLangs = alloc((this.nodeCap as usize) * 4) as i32*;
      this.nodeKinds = alloc((this.nodeCap as usize) * 4) as i32*;
      this.nodeNames = alloc((this.nodeCap as usize) * 4) as i32*;
      this.nodeNormNames = alloc((this.nodeCap as usize) * 4) as i32*;
      this.nodeFiles = alloc((this.nodeCap as usize) * 4) as i32*;
      this.nodeRangeMin = alloc((this.nodeCap as usize) * 8) as f64*;
      this.nodeRangeMax = alloc((this.nodeCap as usize) * 8) as f64*;
      this.nodeHasRange = alloc((this.nodeCap as usize) * 4) as i32*;
      this.edgeFrom = alloc((this.edgeCap as usize) * 4) as i32*;
      this.edgeTo = alloc((this.edgeCap as usize) * 4) as i32*;
      this.edgeRuleIds = alloc((this.edgeCap as usize) * 4) as i32*;
      this.edgeConfidence = alloc((this.edgeCap as usize) * 8) as f64*;
    }
  }

  static create(): CorrespondenceCoordinator {
    return new CorrespondenceCoordinator();
  }

  private internNormalized(p: usize, len: i32): i32 {
    let cap: isize = (len as isize) if len > 0 else 8;
    let buf = new ByteBuffer(cap);
    unsafe {
      let s = p as u8*;
      for (let i: i32 = 0; i < len; i += 1) {
        let ch: i32 = s[i] as i32;
        if (dtIsAlphaNum(ch)) buf.writeByte(dtAsciiLower(ch));
      }
    }
    return this.interner.intern(buf.data as usize, buf.len as i32);
  }

  addNode(
    langPtr: usize,
    langLen: i32,
    kindPtr: usize,
    kindLen: i32,
    namePtr: usize,
    nameLen: i32,
    filePtr: usize,
    fileLen: i32
  ): i32 {
    unsafe {
      if (this.nodeCount >= this.nodeCap) {
        let nc: i32 = this.nodeCap * 2;
        let nl = alloc((nc as usize) * 4) as i32*;
        let nk = alloc((nc as usize) * 4) as i32*;
        let nn = alloc((nc as usize) * 4) as i32*;
        let nnn = alloc((nc as usize) * 4) as i32*;
        let nf = alloc((nc as usize) * 4) as i32*;
        let nr0 = alloc((nc as usize) * 8) as f64*;
        let nr1 = alloc((nc as usize) * 8) as f64*;
        let nhr = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.nodeCount; i += 1) {
          nl[i] = this.nodeLangs[i];
          nk[i] = this.nodeKinds[i];
          nn[i] = this.nodeNames[i];
          nnn[i] = this.nodeNormNames[i];
          nf[i] = this.nodeFiles[i];
          nr0[i] = this.nodeRangeMin[i];
          nr1[i] = this.nodeRangeMax[i];
          nhr[i] = this.nodeHasRange[i];
        }
        this.nodeLangs = nl;
        this.nodeKinds = nk;
        this.nodeNames = nn;
        this.nodeNormNames = nnn;
        this.nodeFiles = nf;
        this.nodeRangeMin = nr0;
        this.nodeRangeMax = nr1;
        this.nodeHasRange = nhr;
        this.nodeCap = nc;
      }
      let id: i32 = this.nodeCount;
      this.nodeLangs[id] = this.interner.intern(langPtr, langLen);
      this.nodeKinds[id] = this.interner.intern(kindPtr, kindLen);
      this.nodeNames[id] = this.interner.intern(namePtr, nameLen);
      this.nodeNormNames[id] = this.internNormalized(namePtr, nameLen);
      this.nodeFiles[id] = this.interner.intern(filePtr, fileLen);
      this.nodeRangeMin[id] = 0.0;
      this.nodeRangeMax[id] = 0.0;
      this.nodeHasRange[id] = 0;
      this.nodeCount = id + 1;
      return id;
    }
  }

  setNodeRange(nodeId: i32, lo: f64, hi: f64): void {
    if (nodeId < 0 || nodeId >= this.nodeCount) return;
    unsafe {
      this.nodeRangeMin[nodeId] = lo;
      this.nodeRangeMax[nodeId] = hi;
      this.nodeHasRange[nodeId] = 1;
    }
  }

  addEdge(fromNode: i32, toNode: i32, rulePtr: usize, ruleLen: i32, confidence: f64): i32 {
    unsafe {
      if (this.edgeCount >= this.edgeCap) {
        let nc: i32 = this.edgeCap * 2;
        let nf = alloc((nc as usize) * 4) as i32*;
        let nt = alloc((nc as usize) * 4) as i32*;
        let nr = alloc((nc as usize) * 4) as i32*;
        let ncf = alloc((nc as usize) * 8) as f64*;
        for (let i: i32 = 0; i < this.edgeCount; i += 1) {
          nf[i] = this.edgeFrom[i];
          nt[i] = this.edgeTo[i];
          nr[i] = this.edgeRuleIds[i];
          ncf[i] = this.edgeConfidence[i];
        }
        this.edgeFrom = nf;
        this.edgeTo = nt;
        this.edgeRuleIds = nr;
        this.edgeConfidence = ncf;
        this.edgeCap = nc;
      }
      let id: i32 = this.edgeCount;
      this.edgeFrom[id] = fromNode;
      this.edgeTo[id] = toNode;
      this.edgeRuleIds[id] = this.interner.intern(rulePtr, ruleLen);
      this.edgeConfidence[id] = confidence;
      this.edgeCount = id + 1;
      return id;
    }
  }

  reconcileCorrespondences(): i32 {
    let matched: i32 = 0;
    let rulePtr: usize = 0;
    let msgPtr: usize = 0;
    unsafe {
      rulePtr = "norm-id-match" as usize;
      msgPtr = "Disjoint cross-domain range" as usize;
      for (let i: i32 = 0; i < this.nodeCount; i += 1) {
        for (let j: i32 = i + 1; j < this.nodeCount; j += 1) {
          if (this.nodeLangs[i] != this.nodeLangs[j] && this.nodeNormNames[i] == this.nodeNormNames[j]) {
            this.addEdge(i, j, rulePtr, 13, 1.0);
            matched += 1;
            if (this.nodeHasRange[i] != 0 && this.nodeHasRange[j] != 0) {
              if (this.nodeRangeMax[i] < this.nodeRangeMin[j] || this.nodeRangeMax[j] < this.nodeRangeMin[i]) {
                this.diags.emit(4101, i, j, msgPtr, 27);
              }
            }
          }
        }
      }
    }
    return matched;
  }

  // Projects matched correspondences into N-ary alignment hyperedges inside `hg`.
  syncToHypergraph(hg: DigitalThreadHypergraph): i32 {
    let created: i32 = 0;
    let nextThreadId: i32 = hg.getThreadCount() + 1;
    unsafe {
      let conflictMsg: usize = "Disjoint cross-domain range" as usize;
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        let f: i32 = this.edgeFrom[e];
        let t: i32 = this.edgeTo[e];
        let domA: i32 = hg.resolveOrRegisterDomain(
          this.interner.getPtr(this.nodeLangs[f]),
          this.interner.getLen(this.nodeLangs[f])
        );
        let domB: i32 = hg.resolveOrRegisterDomain(
          this.interner.getPtr(this.nodeLangs[t]),
          this.interner.getLen(this.nodeLangs[t])
        );
        let slot: i32 = hg.createThread(nextThreadId, 0, ThreadRelation.Aligned as i32);
        nextThreadId += 1;
        hg.bindDomainNode(slot, domA, f);
        hg.bindDomainNode(slot, domB, t);
        if (this.nodeHasRange[f] != 0 && this.nodeHasRange[t] != 0) {
          if (this.nodeRangeMax[f] < this.nodeRangeMin[t] || this.nodeRangeMax[t] < this.nodeRangeMin[f]) {
            hg.markConflict(slot, conflictMsg, 27);
          }
        }
        created += 1;
      }
    }
    return created;
  }

  @alloc(ManualScratch)
  impactAnalysis(rootNode: i32, outNodes: i32*, maxOut: i32): i32 {
    if (rootNode < 0 || rootNode >= this.nodeCount || maxOut <= 0) return 0;
    let savedOff: usize = scratchMark();
    let cnt: i32 = 0;
    unsafe {
      let visited = scratchAlloc((this.nodeCount as usize) * 4) as i32*;
      let queue = scratchAlloc((this.nodeCount as usize) * 4) as i32*;
      for (let i: i32 = 0; i < this.nodeCount; i += 1) visited[i] = 0;
      let head: i32 = 0;
      let tail: i32 = 0;
      visited[rootNode] = 1;
      queue[tail] = rootNode;
      tail += 1;
      while (head < tail) {
        let cur: i32 = queue[head];
        head += 1;
        if (cur != rootNode && cnt < maxOut) {
          outNodes[cnt] = cur;
          cnt += 1;
        }
        for (let e: i32 = 0; e < this.edgeCount; e += 1) {
          let f: i32 = this.edgeFrom[e];
          let t: i32 = this.edgeTo[e];
          if (f == cur && visited[t] == 0) {
            visited[t] = 1;
            queue[tail] = t;
            tail += 1;
          } else if (t == cur && visited[f] == 0) {
            visited[f] = 1;
            queue[tail] = f;
            tail += 1;
          }
        }
      }
    }
    scratchReset(savedOff);
    return cnt;
  }

  diagCount(): i32 {
    return this.diags.count;
  }
}

// ============================================================================
// 3. W3C PROV-O Provenance Graph & Audit Engine (JSON-LD & PROV-N Text)
// ============================================================================

export class ProvenanceGraph {
  interner: DtStringInterner;

  agentCount: i32;
  agentCap: i32;
  agentIds: i32*;
  agentKinds: i32*;
  agentNames: i32*;

  entityCount: i32;
  entityCap: i32;
  entityIds: i32*;
  entityTypes: i32*;
  entityHashes: i32*;
  entityGenBy: i32*;
  entityAttrTo: i32*;
  derivStarts: i32*;
  derivCounts: i32*;

  derivCount: i32;
  derivCap: i32;
  derivTargets: i32*;

  actCount: i32;
  actCap: i32;
  actIds: i32*;
  actTypes: i32*;
  actAgents: i32*;
  usedStarts: i32*;
  usedCounts: i32*;

  usedCount: i32;
  usedCap: i32;
  usedEntities: i32*;

  constructor() {
    this.interner = new DtStringInterner(128, 8192);
    this.agentCount = 0; this.agentCap = 16;
    this.entityCount = 0; this.entityCap = 64;
    this.derivCount = 0; this.derivCap = 128;
    this.actCount = 0; this.actCap = 32;
    this.usedCount = 0; this.usedCap = 128;
    unsafe {
      this.agentIds = alloc((this.agentCap as usize) * 4) as i32*;
      this.agentKinds = alloc((this.agentCap as usize) * 4) as i32*;
      this.agentNames = alloc((this.agentCap as usize) * 4) as i32*;

      this.entityIds = alloc((this.entityCap as usize) * 4) as i32*;
      this.entityTypes = alloc((this.entityCap as usize) * 4) as i32*;
      this.entityHashes = alloc((this.entityCap as usize) * 4) as i32*;
      this.entityGenBy = alloc((this.entityCap as usize) * 4) as i32*;
      this.entityAttrTo = alloc((this.entityCap as usize) * 4) as i32*;
      this.derivStarts = alloc((this.entityCap as usize) * 4) as i32*;
      this.derivCounts = alloc((this.entityCap as usize) * 4) as i32*;

      this.derivTargets = alloc((this.derivCap as usize) * 4) as i32*;

      this.actIds = alloc((this.actCap as usize) * 4) as i32*;
      this.actTypes = alloc((this.actCap as usize) * 4) as i32*;
      this.actAgents = alloc((this.actCap as usize) * 4) as i32*;
      this.usedStarts = alloc((this.actCap as usize) * 4) as i32*;
      this.usedCounts = alloc((this.actCap as usize) * 4) as i32*;

      this.usedEntities = alloc((this.usedCap as usize) * 4) as i32*;
    }
  }

  static create(): ProvenanceGraph {
    return new ProvenanceGraph();
  }

  hashContent(contentPtr: usize, contentLen: i32): i32 {
    let buf = new ByteBuffer(32);
    unsafe {
      buf.writeString("sha256:" as u8*);
    }
    dtHashHex64Into(contentPtr, contentLen, buf);
    return this.interner.intern(buf.data as usize, buf.len as i32);
  }

  addAgent(idPtr: usize, idLen: i32, kind: ProvAgentKind, namePtr: usize, nameLen: i32): i32 {
    unsafe {
      if (this.agentCount >= this.agentCap) {
        let nc: i32 = this.agentCap * 2;
        let ni = alloc((nc as usize) * 4) as i32*;
        let nk = alloc((nc as usize) * 4) as i32*;
        let nn = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.agentCount; i += 1) {
          ni[i] = this.agentIds[i];
          nk[i] = this.agentKinds[i];
          nn[i] = this.agentNames[i];
        }
        this.agentIds = ni;
        this.agentKinds = nk;
        this.agentNames = nn;
        this.agentCap = nc;
      }
      let idx: i32 = this.agentCount;
      this.agentIds[idx] = this.interner.intern(idPtr, idLen);
      this.agentKinds[idx] = kind as i32;
      this.agentNames[idx] = this.interner.intern(namePtr, nameLen);
      this.agentCount = idx + 1;
      return idx;
    }
  }

  addEntity(idPtr: usize, idLen: i32, typePtr: usize, typeLen: i32, contentPtr: usize, contentLen: i32): i32 {
    unsafe {
      if (this.entityCount >= this.entityCap) {
        let nc: i32 = this.entityCap * 2;
        let ni = alloc((nc as usize) * 4) as i32*;
        let nt = alloc((nc as usize) * 4) as i32*;
        let nh = alloc((nc as usize) * 4) as i32*;
        let ng = alloc((nc as usize) * 4) as i32*;
        let na = alloc((nc as usize) * 4) as i32*;
        let nds = alloc((nc as usize) * 4) as i32*;
        let ndc = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.entityCount; i += 1) {
          ni[i] = this.entityIds[i];
          nt[i] = this.entityTypes[i];
          nh[i] = this.entityHashes[i];
          ng[i] = this.entityGenBy[i];
          na[i] = this.entityAttrTo[i];
          nds[i] = this.derivStarts[i];
          ndc[i] = this.derivCounts[i];
        }
        this.entityIds = ni;
        this.entityTypes = nt;
        this.entityHashes = nh;
        this.entityGenBy = ng;
        this.entityAttrTo = na;
        this.derivStarts = nds;
        this.derivCounts = ndc;
        this.entityCap = nc;
      }
      let idx: i32 = this.entityCount;
      this.entityIds[idx] = this.interner.intern(idPtr, idLen);
      this.entityTypes[idx] = this.interner.intern(typePtr, typeLen);
      this.entityHashes[idx] = this.hashContent(contentPtr, contentLen) if (contentPtr != 0 && contentLen > 0) else -1;
      this.entityGenBy[idx] = -1;
      this.entityAttrTo[idx] = -1;
      this.derivStarts[idx] = this.derivCount;
      this.derivCounts[idx] = 0;
      this.entityCount = idx + 1;
      return idx;
    }
  }

  recordActivity(
    actIdPtr: usize,
    actIdLen: i32,
    actTypePtr: usize,
    actTypeLen: i32,
    agentId: i32,
    used: i32*,
    nUsed: i32,
    generated: i32*,
    nGen: i32
  ): i32 {
    unsafe {
      if (this.actCount >= this.actCap) {
        let nc: i32 = this.actCap * 2;
        let ni = alloc((nc as usize) * 4) as i32*;
        let nt = alloc((nc as usize) * 4) as i32*;
        let na = alloc((nc as usize) * 4) as i32*;
        let nus = alloc((nc as usize) * 4) as i32*;
        let nuc = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.actCount; i += 1) {
          ni[i] = this.actIds[i];
          nt[i] = this.actTypes[i];
          na[i] = this.actAgents[i];
          nus[i] = this.usedStarts[i];
          nuc[i] = this.usedCounts[i];
        }
        this.actIds = ni;
        this.actTypes = nt;
        this.actAgents = na;
        this.usedStarts = nus;
        this.usedCounts = nuc;
        this.actCap = nc;
      }
      let aIdx: i32 = this.actCount;
      this.actIds[aIdx] = this.interner.intern(actIdPtr, actIdLen);
      this.actTypes[aIdx] = this.interner.intern(actTypePtr, actTypeLen);
      this.actAgents[aIdx] = agentId;
      this.usedStarts[aIdx] = this.usedCount;
      this.usedCounts[aIdx] = nUsed if nUsed > 0 else 0;
      this.actCount = aIdx + 1;

      for (let u: i32 = 0; u < nUsed; u += 1) {
        if (this.usedCount >= this.usedCap) {
          let nc: i32 = this.usedCap * 2;
          let nu = alloc((nc as usize) * 4) as i32*;
          for (let k: i32 = 0; k < this.usedCount; k += 1) nu[k] = this.usedEntities[k];
          this.usedEntities = nu;
          this.usedCap = nc;
        }
        this.usedEntities[this.usedCount] = used[u];
        this.usedCount += 1;
      }

      for (let g: i32 = 0; g < nGen; g += 1) {
        let eid: i32 = generated[g];
        if (eid < 0 || eid >= this.entityCount) continue;
        this.entityGenBy[eid] = aIdx;
        this.derivStarts[eid] = this.derivCount;
        this.derivCounts[eid] = nUsed if nUsed > 0 else 0;
        for (let u: i32 = 0; u < nUsed; u += 1) {
          if (this.derivCount >= this.derivCap) {
            let nc: i32 = this.derivCap * 2;
            let nd = alloc((nc as usize) * 4) as i32*;
            for (let k: i32 = 0; k < this.derivCount; k += 1) nd[k] = this.derivTargets[k];
            this.derivTargets = nd;
            this.derivCap = nc;
          }
          this.derivTargets[this.derivCount] = used[u];
          this.derivCount += 1;
        }
      }
      return aIdx;
    }
  }

  @alloc(ManualScratch)
  verifyLineage(entityId: i32, outRoots: i32*, maxRoots: i32): i32 {
    if (entityId < 0 || entityId >= this.entityCount) return -1;
    let savedOff: usize = scratchMark();
    let result: i32 = -1;
    unsafe {
      let visited = scratchAlloc((this.entityCount as usize) * 4) as i32*;
      let stack = scratchAlloc((this.entityCount as usize) * 4) as i32*;
      for (let i: i32 = 0; i < this.entityCount; i += 1) visited[i] = 0;
      let sp: i32 = 0;
      stack[sp] = entityId;
      sp += 1;
      let rootCnt: i32 = 0;
      let valid: bool = true;

      while (sp > 0) {
        sp -= 1;
        let cur: i32 = stack[sp];
        if (cur < 0 || cur >= this.entityCount) {
          valid = false;
          break;
        }
        if (visited[cur] != 0) continue;
        visited[cur] = 1;
        let dCnt: i32 = this.derivCounts[cur];
        if (dCnt <= 0) {
          if ((outRoots as usize) != 0 && rootCnt < maxRoots) outRoots[rootCnt] = cur;
          rootCnt += 1;
        } else {
          let dStart: i32 = this.derivStarts[cur];
          for (let i: i32 = 0; i < dCnt; i += 1) {
            let par: i32 = this.derivTargets[dStart + i];
            if (par < 0 || par >= this.entityCount) {
              valid = false;
              break;
            }
            if (visited[par] == 0) {
              stack[sp] = par;
              sp += 1;
            }
          }
          if (!valid) break;
        }
      }
      if (valid && rootCnt > 0) result = rootCnt;
    }
    scratchReset(savedOff);
    return result;
  }

  toJsonLd(outBuf: ByteBuffer): void {
    unsafe {
      outBuf.writeString("{\n  \"@context\": {\"prov\": \"http://www.w3.org/ns/prov#\", \"ms\": \"https://modelscript.io/schema/thread#\"},\n  \"@graph\": [\n" as u8*);
      let first: bool = true;
      for (let i: i32 = 0; i < this.agentCount; i += 1) {
        if (!first) outBuf.writeString(",\n" as u8*);
        first = false;
        let kindStr: u8* = "Person" as u8*;
        if (this.agentKinds[i] == (ProvAgentKind.SoftwareAgent as i32)) kindStr = "SoftwareAgent" as u8*;
        else if (this.agentKinds[i] == (ProvAgentKind.Organization as i32)) kindStr = "Organization" as u8*;
        outBuf.writeString("    {\"@id\": \"agent:" as u8*);
        dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.agentIds[i]), this.interner.getLen(this.agentIds[i]));
        outBuf.writeString("\", \"@type\": [\"prov:Agent\", \"prov:" as u8*);
        outBuf.writeString(kindStr);
        outBuf.writeString("\"], \"prov:name\": \"" as u8*);
        dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.agentNames[i]), this.interner.getLen(this.agentNames[i]));
        outBuf.writeString("\"}" as u8*);
      }
      for (let i: i32 = 0; i < this.actCount; i += 1) {
        if (!first) outBuf.writeString(",\n" as u8*);
        first = false;
        outBuf.writeString("    {\"@id\": \"activity:" as u8*);
        dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.actIds[i]), this.interner.getLen(this.actIds[i]));
        outBuf.writeString("\", \"@type\": [\"prov:Activity\", \"ms:" as u8*);
        dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.actTypes[i]), this.interner.getLen(this.actTypes[i]));
        outBuf.writeString("\"], \"prov:used\": [" as u8*);
        let us: i32 = this.usedStarts[i];
        let uc: i32 = this.usedCounts[i];
        for (let u: i32 = 0; u < uc; u += 1) {
          if (u > 0) outBuf.writeString(", " as u8*);
          let eid: i32 = this.usedEntities[us + u];
          outBuf.writeString("\"entity:" as u8*);
          if (eid >= 0 && eid < this.entityCount) {
            dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.entityIds[eid]), this.interner.getLen(this.entityIds[eid]));
          }
          outBuf.writeByte(34);
        }
        outBuf.writeByte(93);
        let agIdx: i32 = this.actAgents[i];
        if (agIdx >= 0 && agIdx < this.agentCount) {
          outBuf.writeString(", \"prov:wasAssociatedWith\": \"agent:" as u8*);
          dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.agentIds[agIdx]), this.interner.getLen(this.agentIds[agIdx]));
          outBuf.writeByte(34);
        }
        outBuf.writeByte(125);
      }
      for (let i: i32 = 0; i < this.entityCount; i += 1) {
        if (!first) outBuf.writeString(",\n" as u8*);
        first = false;
        outBuf.writeString("    {\"@id\": \"entity:" as u8*);
        dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.entityIds[i]), this.interner.getLen(this.entityIds[i]));
        outBuf.writeString("\", \"@type\": [\"prov:Entity\", \"ms:" as u8*);
        dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.entityTypes[i]), this.interner.getLen(this.entityTypes[i]));
        outBuf.writeString("\"]" as u8*);
        if (this.entityHashes[i] >= 0) {
          outBuf.writeString(", \"ms:contentHash\": \"" as u8*);
          dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.entityHashes[i]), this.interner.getLen(this.entityHashes[i]));
          outBuf.writeByte(34);
        }
        let genAct: i32 = this.entityGenBy[i];
        if (genAct >= 0 && genAct < this.actCount) {
          outBuf.writeString(", \"prov:wasGeneratedBy\": \"activity:" as u8*);
          dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.actIds[genAct]), this.interner.getLen(this.actIds[genAct]));
          outBuf.writeByte(34);
        }
        let dc: i32 = this.derivCounts[i];
        if (dc > 0) {
          let ds: i32 = this.derivStarts[i];
          outBuf.writeString(", \"prov:wasDerivedFrom\": [" as u8*);
          for (let d: i32 = 0; d < dc; d += 1) {
            if (d > 0) outBuf.writeString(", " as u8*);
            let pid: i32 = this.derivTargets[ds + d];
            outBuf.writeString("\"entity:" as u8*);
            if (pid >= 0 && pid < this.entityCount) {
              dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.entityIds[pid]), this.interner.getLen(this.entityIds[pid]));
            }
            outBuf.writeByte(34);
          }
          outBuf.writeByte(93);
        }
        outBuf.writeByte(125);
      }
      outBuf.writeString("\n  ]\n}\n" as u8*);
    }
  }

  // Serializes the provenance graph in W3C PROV-N text notation.
  toProvText(outBuf: ByteBuffer): void {
    unsafe {
      outBuf.writeString("document\n" as u8*);
      outBuf.writeString("  prefix ms <https://modelscript.io/schema/thread#>\n" as u8*);
      for (let i: i32 = 0; i < this.agentCount; i += 1) {
        outBuf.writeString("  agent(" as u8*);
        dtBufWriteSlice(outBuf, this.interner.getPtr(this.agentIds[i]), this.interner.getLen(this.agentIds[i]));
        outBuf.writeString(", [prov:label=\"" as u8*);
        dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.agentNames[i]), this.interner.getLen(this.agentNames[i]));
        outBuf.writeString("\"])\n" as u8*);
      }
      for (let i: i32 = 0; i < this.entityCount; i += 1) {
        outBuf.writeString("  entity(" as u8*);
        dtBufWriteSlice(outBuf, this.interner.getPtr(this.entityIds[i]), this.interner.getLen(this.entityIds[i]));
        outBuf.writeString(", [prov:type=\"ms:" as u8*);
        dtBufWriteSlice(outBuf, this.interner.getPtr(this.entityTypes[i]), this.interner.getLen(this.entityTypes[i]));
        outBuf.writeByte(34);
        if (this.entityHashes[i] >= 0) {
          outBuf.writeString(", ms:contentHash=\"" as u8*);
          dtBufWriteSlice(outBuf, this.interner.getPtr(this.entityHashes[i]), this.interner.getLen(this.entityHashes[i]));
          outBuf.writeByte(34);
        }
        outBuf.writeString("])\n" as u8*);
      }
      for (let i: i32 = 0; i < this.actCount; i += 1) {
        outBuf.writeString("  activity(" as u8*);
        dtBufWriteSlice(outBuf, this.interner.getPtr(this.actIds[i]), this.interner.getLen(this.actIds[i]));
        outBuf.writeString(", [prov:type=\"ms:" as u8*);
        dtBufWriteSlice(outBuf, this.interner.getPtr(this.actTypes[i]), this.interner.getLen(this.actTypes[i]));
        outBuf.writeString("\"])\n" as u8*);
        let agIdx: i32 = this.actAgents[i];
        if (agIdx >= 0 && agIdx < this.agentCount) {
          outBuf.writeString("  wasAssociatedWith(" as u8*);
          dtBufWriteSlice(outBuf, this.interner.getPtr(this.actIds[i]), this.interner.getLen(this.actIds[i]));
          outBuf.writeString(", " as u8*);
          dtBufWriteSlice(outBuf, this.interner.getPtr(this.agentIds[agIdx]), this.interner.getLen(this.agentIds[agIdx]));
          outBuf.writeString(")\n" as u8*);
        }
        let us: i32 = this.usedStarts[i];
        let uc: i32 = this.usedCounts[i];
        for (let u: i32 = 0; u < uc; u += 1) {
          let eid: i32 = this.usedEntities[us + u];
          if (eid < 0 || eid >= this.entityCount) continue;
          outBuf.writeString("  used(" as u8*);
          dtBufWriteSlice(outBuf, this.interner.getPtr(this.actIds[i]), this.interner.getLen(this.actIds[i]));
          outBuf.writeString(", " as u8*);
          dtBufWriteSlice(outBuf, this.interner.getPtr(this.entityIds[eid]), this.interner.getLen(this.entityIds[eid]));
          outBuf.writeString(")\n" as u8*);
        }
      }
      for (let i: i32 = 0; i < this.entityCount; i += 1) {
        let genAct: i32 = this.entityGenBy[i];
        if (genAct >= 0 && genAct < this.actCount) {
          outBuf.writeString("  wasGeneratedBy(" as u8*);
          dtBufWriteSlice(outBuf, this.interner.getPtr(this.entityIds[i]), this.interner.getLen(this.entityIds[i]));
          outBuf.writeString(", " as u8*);
          dtBufWriteSlice(outBuf, this.interner.getPtr(this.actIds[genAct]), this.interner.getLen(this.actIds[genAct]));
          outBuf.writeString(")\n" as u8*);
        }
        let ds: i32 = this.derivStarts[i];
        let dc: i32 = this.derivCounts[i];
        for (let d: i32 = 0; d < dc; d += 1) {
          let pid: i32 = this.derivTargets[ds + d];
          if (pid < 0 || pid >= this.entityCount) continue;
          outBuf.writeString("  wasDerivedFrom(" as u8*);
          dtBufWriteSlice(outBuf, this.interner.getPtr(this.entityIds[i]), this.interner.getLen(this.entityIds[i]));
          outBuf.writeString(", " as u8*);
          dtBufWriteSlice(outBuf, this.interner.getPtr(this.entityIds[pid]), this.interner.getLen(this.entityIds[pid]));
          outBuf.writeString(")\n" as u8*);
        }
      }
      outBuf.writeString("endDocument\n" as u8*);
    }
  }
}

// ============================================================================
// 4. Deterministic Lockfile & Non-Mutating What-If Analyzer
// ============================================================================

export struct ThreadLockfileDiff {
  isClean: bool;
  addedCount: i32;
  removedCount: i32;
  changedCount: i32;
  regressedToUnsatCount: i32;
  fileHashChangeCount: i32;
}

export class ThreadLockfile {
  interner: DtStringInterner;
  overallStatus: ThreadLinkStatus;
  workspaceHashId: i32;

  fileCount: i32;
  fileCap: i32;
  fileNames: i32*;
  fileHashes: i32*;

  linkCount: i32;
  linkCap: i32;
  linkIds: i32*;
  linkValues: i32*;
  linkUnits: i32*;
  linkStatus: i32*;

  constructor() {
    this.interner = new DtStringInterner(128, 8192);
    this.overallStatus = ThreadLinkStatus.Sat;
    this.workspaceHashId = -1;
    this.fileCount = 0; this.fileCap = 32;
    this.linkCount = 0; this.linkCap = 64;
    unsafe {
      this.fileNames = alloc((this.fileCap as usize) * 4) as i32*;
      this.fileHashes = alloc((this.fileCap as usize) * 4) as i32*;
      this.linkIds = alloc((this.linkCap as usize) * 4) as i32*;
      this.linkValues = alloc((this.linkCap as usize) * 4) as i32*;
      this.linkUnits = alloc((this.linkCap as usize) * 4) as i32*;
      this.linkStatus = alloc((this.linkCap as usize) * 4) as i32*;
    }
  }

  static create(): ThreadLockfile {
    return new ThreadLockfile();
  }

  addFile(namePtr: usize, nameLen: i32, contentPtr: usize, contentLen: i32): void {
    unsafe {
      if (this.fileCount >= this.fileCap) {
        let nc: i32 = this.fileCap * 2;
        let nn = alloc((nc as usize) * 4) as i32*;
        let nh = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.fileCount; i += 1) {
          nn[i] = this.fileNames[i];
          nh[i] = this.fileHashes[i];
        }
        this.fileNames = nn;
        this.fileHashes = nh;
        this.fileCap = nc;
      }
      let hBuf = new ByteBuffer(32);
      dtHashHex64Into(contentPtr, contentLen, hBuf);
      let idx: i32 = this.fileCount;
      this.fileNames[idx] = this.interner.intern(namePtr, nameLen);
      this.fileHashes[idx] = this.interner.intern(hBuf.data as usize, hBuf.len as i32);
      this.fileCount = idx + 1;
    }
  }

  addLink(
    idPtr: usize,
    idLen: i32,
    valPtr: usize,
    valLen: i32,
    unitPtr: usize,
    unitLen: i32,
    status: ThreadLinkStatus
  ): void {
    unsafe {
      if (this.linkCount >= this.linkCap) {
        let nc: i32 = this.linkCap * 2;
        let ni = alloc((nc as usize) * 4) as i32*;
        let nv = alloc((nc as usize) * 4) as i32*;
        let nu = alloc((nc as usize) * 4) as i32*;
        let ns = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.linkCount; i += 1) {
          ni[i] = this.linkIds[i];
          nv[i] = this.linkValues[i];
          nu[i] = this.linkUnits[i];
          ns[i] = this.linkStatus[i];
        }
        this.linkIds = ni;
        this.linkValues = nv;
        this.linkUnits = nu;
        this.linkStatus = ns;
        this.linkCap = nc;
      }
      let idx: i32 = this.linkCount;
      this.linkIds[idx] = this.interner.intern(idPtr, idLen);
      this.linkValues[idx] = this.interner.intern(valPtr, valLen);
      this.linkUnits[idx] = this.interner.intern(unitPtr, unitLen);
      this.linkStatus[idx] = status as i32;
      this.linkCount = idx + 1;
      if (status == ThreadLinkStatus.Unsat) this.overallStatus = ThreadLinkStatus.Unsat;
    }
  }

  finalize(): void {
    unsafe {
      for (let i: i32 = 0; i < this.fileCount; i += 1) {
        for (let j: i32 = i + 1; j < this.fileCount; j += 1) {
          let a: i32 = this.fileNames[i];
          let b: i32 = this.fileNames[j];
          if (dtCmpLex(this.interner.getPtr(a), this.interner.getLen(a),
                       this.interner.getPtr(b), this.interner.getLen(b)) > 0) {
            this.fileNames[i] = b; this.fileNames[j] = a;
            let th: i32 = this.fileHashes[i]; this.fileHashes[i] = this.fileHashes[j]; this.fileHashes[j] = th;
          }
        }
      }
      let acc = new ByteBuffer(256);
      for (let i: i32 = 0; i < this.fileCount; i += 1) {
        if (i > 0) acc.writeByte(10);
        dtBufWriteSlice(acc, this.interner.getPtr(this.fileNames[i]), this.interner.getLen(this.fileNames[i]));
        acc.writeByte(0);
        dtBufWriteSlice(acc, this.interner.getPtr(this.fileHashes[i]), this.interner.getLen(this.fileHashes[i]));
      }
      let wHash = new ByteBuffer(32);
      dtHashHex64Into(acc.data as usize, acc.len as i32, wHash);
      this.workspaceHashId = this.interner.intern(wHash.data as usize, wHash.len as i32);
    }
  }

  workspaceHashPtr(outLenPtr: usize): usize {
    unsafe {
      if (this.workspaceHashId < 0) {
        if (outLenPtr != 0) (outLenPtr as i32*)[0] = 0;
        return 0;
      }
      if (outLenPtr != 0) (outLenPtr as i32*)[0] = this.interner.getLen(this.workspaceHashId);
      return this.interner.getPtr(this.workspaceHashId);
    }
  }

  cloneForWhatIf(): ThreadLockfile {
    let copy = new ThreadLockfile();
    unsafe {
      for (let i: i32 = 0; i < this.fileCount; i += 1) {
        let fnId: i32 = copy.interner.intern(this.interner.getPtr(this.fileNames[i]), this.interner.getLen(this.fileNames[i]));
        let fhId: i32 = copy.interner.intern(this.interner.getPtr(this.fileHashes[i]), this.interner.getLen(this.fileHashes[i]));
        if (copy.fileCount >= copy.fileCap) {
          let nc: i32 = copy.fileCap * 2;
          let nn = alloc((nc as usize) * 4) as i32*;
          let nh = alloc((nc as usize) * 4) as i32*;
          for (let k: i32 = 0; k < copy.fileCount; k += 1) { nn[k] = copy.fileNames[k]; nh[k] = copy.fileHashes[k]; }
          copy.fileNames = nn; copy.fileHashes = nh; copy.fileCap = nc;
        }
        copy.fileNames[copy.fileCount] = fnId;
        copy.fileHashes[copy.fileCount] = fhId;
        copy.fileCount += 1;
      }
      for (let i: i32 = 0; i < this.linkCount; i += 1) {
        copy.addLink(
          this.interner.getPtr(this.linkIds[i]), this.interner.getLen(this.linkIds[i]),
          this.interner.getPtr(this.linkValues[i]), this.interner.getLen(this.linkValues[i]),
          this.interner.getPtr(this.linkUnits[i]), this.interner.getLen(this.linkUnits[i]),
          this.linkStatus[i] as ThreadLinkStatus
        );
      }
      copy.workspaceHashId = -1;
      copy.finalize();
    }
    return copy;
  }

  diffAgainst(current: ThreadLockfile): ThreadLockfileDiff {
    let added: i32 = 0;
    let removed: i32 = 0;
    let changed: i32 = 0;
    let regressed: i32 = 0;
    let fileDiffs: i32 = 0;

    unsafe {
      for (let i: i32 = 0; i < current.fileCount; i += 1) {
        let fnP: usize = current.interner.getPtr(current.fileNames[i]);
        let fnL: i32 = current.interner.getLen(current.fileNames[i]);
        let fhP: usize = current.interner.getPtr(current.fileHashes[i]);
        let fhL: i32 = current.interner.getLen(current.fileHashes[i]);
        let found: bool = false;
        for (let j: i32 = 0; j < this.fileCount; j += 1) {
          let bP: usize = this.interner.getPtr(this.fileNames[j]);
          let bL: i32 = this.interner.getLen(this.fileNames[j]);
          if (dtCmpLex(fnP, fnL, bP, bL) == 0) {
            found = true;
            let bhP: usize = this.interner.getPtr(this.fileHashes[j]);
            let bhL: i32 = this.interner.getLen(this.fileHashes[j]);
            if (dtCmpLex(fhP, fhL, bhP, bhL) != 0) fileDiffs += 1;
            break;
          }
        }
        if (!found) fileDiffs += 1;
      }
      for (let j: i32 = 0; j < this.fileCount; j += 1) {
        let bP: usize = this.interner.getPtr(this.fileNames[j]);
        let bL: i32 = this.interner.getLen(this.fileNames[j]);
        let found: bool = false;
        for (let i: i32 = 0; i < current.fileCount; i += 1) {
          if (dtCmpLex(current.interner.getPtr(current.fileNames[i]), current.interner.getLen(current.fileNames[i]), bP, bL) == 0) {
            found = true;
            break;
          }
        }
        if (!found) fileDiffs += 1;
      }

      for (let i: i32 = 0; i < current.linkCount; i += 1) {
        let idP: usize = current.interner.getPtr(current.linkIds[i]);
        let idL: i32 = current.interner.getLen(current.linkIds[i]);
        let found: bool = false;
        for (let j: i32 = 0; j < this.linkCount; j += 1) {
          if (dtCmpLex(idP, idL, this.interner.getPtr(this.linkIds[j]), this.interner.getLen(this.linkIds[j])) == 0) {
            found = true;
            let curV: usize = current.interner.getPtr(current.linkValues[i]);
            let curVL: i32 = current.interner.getLen(current.linkValues[i]);
            let basV: usize = this.interner.getPtr(this.linkValues[j]);
            let basVL: i32 = this.interner.getLen(this.linkValues[j]);
            if (dtCmpLex(curV, curVL, basV, basVL) != 0 || current.linkStatus[i] != this.linkStatus[j]) {
              changed += 1;
              if (this.linkStatus[j] != (ThreadLinkStatus.Unsat as i32) &&
                  current.linkStatus[i] == (ThreadLinkStatus.Unsat as i32)) {
                regressed += 1;
              }
            }
            break;
          }
        }
        if (!found) {
          added += 1;
          if (current.linkStatus[i] == (ThreadLinkStatus.Unsat as i32)) regressed += 1;
        }
      }
      for (let j: i32 = 0; j < this.linkCount; j += 1) {
        let bIdP: usize = this.interner.getPtr(this.linkIds[j]);
        let bIdL: i32 = this.interner.getLen(this.linkIds[j]);
        let found: bool = false;
        for (let i: i32 = 0; i < current.linkCount; i += 1) {
          if (dtCmpLex(current.interner.getPtr(current.linkIds[i]), current.interner.getLen(current.linkIds[i]), bIdP, bIdL) == 0) {
            found = true;
            break;
          }
        }
        if (!found) removed += 1;
      }
    }

    return ThreadLockfileDiff {
      isClean: added == 0 && removed == 0 && changed == 0 && fileDiffs == 0,
      addedCount: added,
      removedCount: removed,
      changedCount: changed,
      regressedToUnsatCount: regressed,
      fileHashChangeCount: fileDiffs,
    };
  }

  toJson(outBuf: ByteBuffer): void {
    unsafe {
      outBuf.writeString("{\"schemaVersion\":1,\"workspaceHash\":\"" as u8*);
      if (this.workspaceHashId >= 0) {
        dtBufWriteSlice(outBuf, this.interner.getPtr(this.workspaceHashId), this.interner.getLen(this.workspaceHashId));
      }
      outBuf.writeString("\",\"overallStatus\":\"" as u8*);
      outBuf.writeString(("SAT" as u8*) if this.overallStatus == ThreadLinkStatus.Sat else ("UNSAT" as u8*));
      outBuf.writeString("\",\"links\":[" as u8*);
      for (let i: i32 = 0; i < this.linkCount; i += 1) {
        if (i > 0) outBuf.writeByte(44);
        outBuf.writeString("{\"id\":\"" as u8*);
        dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.linkIds[i]), this.interner.getLen(this.linkIds[i]));
        outBuf.writeString("\",\"value\":\"" as u8*);
        dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.linkValues[i]), this.interner.getLen(this.linkValues[i]));
        outBuf.writeString("\",\"unit\":\"" as u8*);
        dtBufWriteJsonEscaped(outBuf, this.interner.getPtr(this.linkUnits[i]), this.interner.getLen(this.linkUnits[i]));
        outBuf.writeString("\",\"status\":\"" as u8*);
        if (this.linkStatus[i] == (ThreadLinkStatus.Unsat as i32)) outBuf.writeString("UNSAT" as u8*);
        else if (this.linkStatus[i] == (ThreadLinkStatus.Stale as i32)) outBuf.writeString("STALE" as u8*);
        else outBuf.writeString("SAT" as u8*);
        outBuf.writeString("\"}" as u8*);
      }
      outBuf.writeString("]}" as u8*);
    }
  }
}

export struct WhatIfRequirementImpact {
  reqIdx: i32;
  beforePassed: bool;
  afterPassed: bool;
  flip: WhatIfFlip;
  marginBefore: f64;
  marginAfter: f64;
}

export class WhatIfAnalyzer {
  paramCount: i32;
  paramVals: f64*;
  reqCount: i32;
  reqTargetParam: i32*;
  reqSense: i32*;
  reqScale: f64*;
  reqBias: f64*;
  reqLimit: f64*;

  constructor(maxParams: i32, maxReqs: i32) {
    let mp: i32 = maxParams if maxParams > 8 else 32;
    let mr: i32 = maxReqs if maxReqs > 8 else 32;
    this.paramCount = 0;
    this.reqCount = 0;
    unsafe {
      this.paramVals = alloc((mp as usize) * 8) as f64*;
      this.reqTargetParam = alloc((mr as usize) * 4) as i32*;
      this.reqSense = alloc((mr as usize) * 4) as i32*;
      this.reqScale = alloc((mr as usize) * 8) as f64*;
      this.reqBias = alloc((mr as usize) * 8) as f64*;
      this.reqLimit = alloc((mr as usize) * 8) as f64*;
    }
  }

  static create(maxParams: i32, maxReqs: i32): WhatIfAnalyzer {
    return new WhatIfAnalyzer(maxParams, maxReqs);
  }

  addParam(val: f64): i32 {
    let id: i32 = this.paramCount;
    unsafe { this.paramVals[id] = val; }
    this.paramCount = id + 1;
    return id;
  }

  addRequirement(paramIdx: i32, sense: ConstraintSense, scale: f64, bias: f64, limit: f64): i32 {
    let id: i32 = this.reqCount;
    unsafe {
      this.reqTargetParam[id] = paramIdx;
      this.reqSense[id] = sense as i32;
      this.reqScale[id] = scale;
      this.reqBias[id] = bias;
      this.reqLimit[id] = limit;
    }
    this.reqCount = id + 1;
    return id;
  }

  evalMargin(reqIdx: i32, paramVal: f64): f64 {
    unsafe {
      let metric: f64 = this.reqScale[reqIdx] * paramVal + this.reqBias[reqIdx];
      let lim: f64 = this.reqLimit[reqIdx];
      if (this.reqSense[reqIdx] == (ConstraintSense.SenseLe as i32)) return lim - metric;
      return metric - lim;
    }
  }

  previewParameterChange(paramIdx: i32, newVal: f64, outImpacts: WhatIfRequirementImpact*): i32 {
    let cnt: i32 = 0;
    unsafe {
      let oldVal: f64 = this.paramVals[paramIdx];
      for (let r: i32 = 0; r < this.reqCount; r += 1) {
        if (this.reqTargetParam[r] != paramIdx) continue;
        let m0: f64 = this.evalMargin(r, oldVal);
        let m1: f64 = this.evalMargin(r, newVal);
        let p0: bool = m0 >= 0.0;
        let p1: bool = m1 >= 0.0;
        let fl: WhatIfFlip = WhatIfFlip.Unchanged;
        if (p0 && !p1) fl = WhatIfFlip.PassToFail;
        else if (!p0 && p1) fl = WhatIfFlip.FailToPass;
        outImpacts[cnt] = WhatIfRequirementImpact {
          reqIdx: r,
          beforePassed: p0,
          afterPassed: p1,
          flip: fl,
          marginBefore: m0,
          marginAfter: m1,
        };
        cnt += 1;
      }
    }
    return cnt;
  }

  computeSensitivity(paramIdx: i32, reqIdx: i32, delta: f64): f64 {
    let base: f64 = 0.0;
    unsafe { base = this.paramVals[paramIdx]; }
    let h: f64 = delta if abs(delta) > 1.0e-12 else max(1.0e-5, abs(base) * 1.0e-4);
    let mPlus: f64 = this.evalMargin(reqIdx, base + h);
    let mMinus: f64 = this.evalMargin(reqIdx, base - h);
    return (mPlus - mMinus) / (2.0 * h);
  }

  // Non-mutating lockfile what-if query: clones baseline, applies predicted SAT/UNSAT transitions
  // for links mapped to requirements affected by `paramIdx -> newVal`, and returns the diff.
  queryLockfileWhatIf(
    baseline: ThreadLockfile,
    paramIdx: i32,
    newVal: f64,
    linkIndices: i32*,
    reqIndices: i32*,
    mapCount: i32
  ): ThreadLockfileDiff {
    let hyp: ThreadLockfile = baseline.cloneForWhatIf();
    unsafe {
      let valBuf = new ByteBuffer(32);
      dtBufPushF64Fixed(valBuf, newVal, 4);
      let newValId: i32 = hyp.interner.intern(valBuf.data as usize, valBuf.len as i32);
      for (let i: i32 = 0; i < mapCount; i += 1) {
        let li: i32 = linkIndices[i];
        let ri: i32 = reqIndices[i];
        if (li < 0 || li >= hyp.linkCount || ri < 0 || ri >= this.reqCount) continue;
        if (this.reqTargetParam[ri] != paramIdx) continue;
        let marginAfter: f64 = this.evalMargin(ri, newVal);
        hyp.linkValues[li] = newValId;
        if (marginAfter >= 0.0) {
          hyp.linkStatus[li] = ThreadLinkStatus.Sat as i32;
        } else {
          hyp.linkStatus[li] = ThreadLinkStatus.Unsat as i32;
          hyp.overallStatus = ThreadLinkStatus.Unsat;
        }
      }
    }
    return baseline.diffAgainst(hyp);
  }
}

// ============================================================================
// 5. GD&T Tolerance Stack-Up, Shape Refitter, Two-Phase Simplex, & HTML Reporter
// ============================================================================

export struct StackContributor {
  partId: i32;
  direction: i32;
  nominal: f64;
  tolerance: f64;
  cpk: f64;
}

export struct ToleranceStackResult {
  nominalClearance: f64;
  variation: f64;
  minClearance: f64;
  maxClearance: f64;
  isSatisfied: bool;
  violation: ToleranceViolation;
  topContributorIdx: i32;
  topContributorPct: f64;
}

export function gdtAnalyzeStack(
  contributors: StackContributor*,
  n: i32,
  targetMin: f64,
  targetMax: f64,
  method: ToleranceMethod
): ToleranceStackResult {
  let nom: f64 = 0.0;
  let sumTol: f64 = 0.0;
  let sumTolSq: f64 = 0.0;
  let sumSigmaSq: f64 = 0.0;
  let topIdx: i32 = -1;
  let maxTol: f64 = -1.0;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      let c: StackContributor = contributors[i];
      let dir: f64 = 1.0 if c.direction >= 0 else -1.0;
      nom += dir * c.nominal;
      let t: f64 = abs(c.tolerance);
      sumTol += t;
      sumTolSq += t * t;
      let cpk: f64 = c.cpk if c.cpk > 0.0 else 1.33;
      let sigma: f64 = t / (3.0 * cpk);
      sumSigmaSq += sigma * sigma;
      if (t > maxTol) {
        maxTol = t;
        topIdx = i;
      }
    }
  }
  let variation: f64 = sumTol;
  if (method == ToleranceMethod.Rss) variation = sqrt(sumTolSq);
  else if (method == ToleranceMethod.SixSigma) variation = 3.0 * sqrt(sumSigmaSq);

  let minClr: f64 = nom - variation;
  let maxClr: f64 = nom + variation;
  let viol: ToleranceViolation = ToleranceViolation.ViolNone;
  if (minClr < targetMin) viol = ToleranceViolation.ViolInterference;
  else if (maxClr > targetMax) viol = ToleranceViolation.ViolExcessivePlay;
  let pct: f64 = ((maxTol / sumTol) * 100.0) if (sumTol > 0.0 && topIdx >= 0) else 0.0;
  return ToleranceStackResult {
    nominalClearance: nom,
    variation: variation,
    minClearance: minClr,
    maxClearance: maxClr,
    isSatisfied: viol == ToleranceViolation.ViolNone,
    violation: viol,
    topContributorIdx: topIdx,
    topContributorPct: pct,
  };
}

export struct SurfacePoint3D {
  x: f64;
  y: f64;
  z: f64;
}

export struct CylinderFitResult {
  centerU: f64;
  centerV: f64;
  radius: f64;
  residualRms: f64;
  nominalRadius: f64;
  deltaRadius: f64;
}

export struct WallThicknessFitResult {
  nominalThickness: f64;
  fittedThickness: f64;
  deltaThickness: f64;
  residualRms: f64;
}

@alloc(ManualScratch)
export function shapeFitCylinderRadius(
  points: SurfacePoint3D*,
  n: i32,
  nominalRadius: f64,
  plane: ProjectionPlane
): CylinderFitResult {
  if (n < 3) {
    return CylinderFitResult {
      centerU: 0.0, centerV: 0.0, radius: nominalRadius,
      residualRms: 0.0, nominalRadius: nominalRadius, deltaRadius: 0.0,
    };
  }
  let savedOff: usize = scratchMark();
  let uc: f64 = 0.0;
  let vc: f64 = 0.0;
  let rFit: f64 = nominalRadius;
  let rms: f64 = 0.0;
  unsafe {
    let uArr = scratchAlloc((n as usize) * 8) as f64*;
    let vArr = scratchAlloc((n as usize) * 8) as f64*;
    let su: f64 = 0.0; let sv: f64 = 0.0;
    let su2: f64 = 0.0; let sv2: f64 = 0.0; let suv: f64 = 0.0;
    let su3: f64 = 0.0; let sv3: f64 = 0.0; let su1v2: f64 = 0.0; let su2v1: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let pt: SurfacePoint3D = points[i];
      let u: f64 = pt.x;
      let v: f64 = pt.y;
      if (plane == ProjectionPlane.XZ) v = pt.z;
      else if (plane == ProjectionPlane.YZ) { u = pt.y; v = pt.z; }
      uArr[i] = u; vArr[i] = v;
      let u2: f64 = u * u; let v2: f64 = v * v;
      su += u; sv += v; su2 += u2; sv2 += v2; suv += u * v;
      su3 += u2 * u; sv3 += v2 * v; su1v2 += u * v2; su2v1 += u2 * v;
    }
    let nf: f64 = n as f64;
    uc = su / nf; vc = sv / nf;
    let aMat: f64 = nf * su2 - su * su;
    let bMat: f64 = nf * suv - su * sv;
    let cMat: f64 = nf * sv2 - sv * sv;
    let dRhs: f64 = 0.5 * (nf * (su3 + su1v2) - su * (su2 + sv2));
    let eRhs: f64 = 0.5 * (nf * (su2v1 + sv3) - sv * (su2 + sv2));
    let denom: f64 = aMat * cMat - bMat * bMat;
    if (abs(denom) > 1.0e-12) {
      uc = (dRhs * cMat - bMat * eRhs) / denom;
      vc = (aMat * eRhs - bMat * dRhs) / denom;
    }
    let sumR: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let du: f64 = uArr[i] - uc;
      let dv: f64 = vArr[i] - vc;
      sumR += sqrt(du * du + dv * dv);
    }
    rFit = sumR / nf;
    let sumSq: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let du: f64 = uArr[i] - uc;
      let dv: f64 = vArr[i] - vc;
      let diff: f64 = sqrt(du * du + dv * dv) - rFit;
      sumSq += diff * diff;
    }
    rms = sqrt(sumSq / nf);
  }
  scratchReset(savedOff);
  return CylinderFitResult {
    centerU: uc, centerV: vc, radius: rFit, residualRms: rms,
    nominalRadius: nominalRadius, deltaRadius: rFit - nominalRadius,
  };
}

export function shapeFitWallThickness(
  innerPts: SurfacePoint3D*,
  outerPts: SurfacePoint3D*,
  n: i32,
  nominalThickness: f64
): WallThicknessFitResult {
  if (n <= 0) {
    return WallThicknessFitResult {
      nominalThickness: nominalThickness, fittedThickness: nominalThickness,
      deltaThickness: 0.0, residualRms: 0.0,
    };
  }
  let nf: f64 = n as f64;
  let sumT: f64 = 0.0;
  let sumSq: f64 = 0.0;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      let p0: SurfacePoint3D = innerPts[i];
      let p1: SurfacePoint3D = outerPts[i];
      let dx: f64 = p1.x - p0.x; let dy: f64 = p1.y - p0.y; let dz: f64 = p1.z - p0.z;
      sumT += sqrt(dx * dx + dy * dy + dz * dz);
    }
    let tFit: f64 = sumT / nf;
    for (let i: i32 = 0; i < n; i += 1) {
      let p0: SurfacePoint3D = innerPts[i];
      let p1: SurfacePoint3D = outerPts[i];
      let dx: f64 = p1.x - p0.x; let dy: f64 = p1.y - p0.y; let dz: f64 = p1.z - p0.z;
      let diff: f64 = sqrt(dx * dx + dy * dy + dz * dz) - tFit;
      sumSq += diff * diff;
    }
    return WallThicknessFitResult {
      nominalThickness: nominalThickness,
      fittedThickness: tFit,
      deltaThickness: tFit - nominalThickness,
      residualRms: sqrt(sumSq / nf),
    };
  }
}

export function shapeEmitWritebackPatch(
  paramPtr: usize,
  paramLen: i32,
  optimizedVal: f64,
  outScadBuf: ByteBuffer,
  outSysmlBuf: ByteBuffer
): void {
  unsafe {
    dtBufWriteSlice(outScadBuf, paramPtr, paramLen);
    outScadBuf.writeString(" = " as u8*);
    dtBufPushF64Fixed(outScadBuf, optimizedVal, 4);
    outScadBuf.writeString("; // Refit by ModelScript\n" as u8*);

    outSysmlBuf.writeString("attribute def " as u8*);
    dtBufWriteSlice(outSysmlBuf, paramPtr, paramLen);
    outSysmlBuf.writeString(" : Real = " as u8*);
    dtBufPushF64Fixed(outSysmlBuf, optimizedVal, 4);
    outSysmlBuf.writeString(";\n" as u8*);
  }
}

function dtSimplexPivot(tab: f64*, basic: i32*, numRows: i32, totCols: i32, leaveRow: i32, enterCol: i32): void {
  unsafe {
    let piv: f64 = tab[leaveRow * totCols + enterCol];
    for (let c: i32 = 0; c < totCols; c += 1) {
      tab[leaveRow * totCols + c] = tab[leaveRow * totCols + c] / piv;
    }
    for (let r: i32 = 0; r <= numRows; r += 1) {
      if (r == leaveRow) continue;
      let factor: f64 = tab[r * totCols + enterCol];
      if (abs(factor) > 1.0e-15) {
        for (let c: i32 = 0; c < totCols; c += 1) {
          tab[r * totCols + c] = tab[r * totCols + c] - factor * tab[leaveRow * totCols + c];
        }
      }
    }
    basic[leaveRow] = enterCol;
  }
}

export class PhysicsSimplexReconciler {
  paramCount: i32;
  paramCap: i32;
  lb: f64*;
  ub: f64*;

  propCount: i32;
  propCap: i32;
  propParam: i32*;
  propVal: f64*;
  propWeight: f64*;

  conCount: i32;
  conCap: i32;
  conSense: i32*;
  conRhs: f64*;
  conCoeffs: f64*;

  constructor() {
    this.paramCount = 0; this.paramCap = 16;
    this.propCount = 0; this.propCap = 64;
    this.conCount = 0; this.conCap = 32;
    unsafe {
      this.lb = alloc((this.paramCap as usize) * 8) as f64*;
      this.ub = alloc((this.paramCap as usize) * 8) as f64*;
      this.propParam = alloc((this.propCap as usize) * 4) as i32*;
      this.propVal = alloc((this.propCap as usize) * 8) as f64*;
      this.propWeight = alloc((this.propCap as usize) * 8) as f64*;
      this.conSense = alloc((this.conCap as usize) * 4) as i32*;
      this.conRhs = alloc((this.conCap as usize) * 8) as f64*;
      this.conCoeffs = alloc(((this.conCap * this.paramCap) as usize) * 8) as f64*;
    }
  }

  static create(): PhysicsSimplexReconciler {
    return new PhysicsSimplexReconciler();
  }

  addParameter(minBound: f64, maxBound: f64): i32 {
    if (this.paramCount >= this.paramCap) return -1;
    let id: i32 = this.paramCount;
    unsafe { this.lb[id] = minBound; this.ub[id] = maxBound; }
    this.paramCount = id + 1;
    return id;
  }

  addProposal(paramId: i32, value: f64, weight: f64): void {
    unsafe {
      if (this.propCount >= this.propCap) {
        let nc: i32 = this.propCap * 2;
        let np = alloc((nc as usize) * 4) as i32*;
        let nv = alloc((nc as usize) * 8) as f64*;
        let nw = alloc((nc as usize) * 8) as f64*;
        for (let i: i32 = 0; i < this.propCount; i += 1) {
          np[i] = this.propParam[i]; nv[i] = this.propVal[i]; nw[i] = this.propWeight[i];
        }
        this.propParam = np; this.propVal = nv; this.propWeight = nw; this.propCap = nc;
      }
      let idx: i32 = this.propCount;
      this.propParam[idx] = paramId;
      this.propVal[idx] = value;
      this.propWeight[idx] = weight if weight > 0.0 else 1.0;
      this.propCount = idx + 1;
    }
  }

  addConstraint(sense: ConstraintSense, coeffs: f64*, rhs: f64): void {
    if (this.conCount >= this.conCap) return;
    let idx: i32 = this.conCount;
    unsafe {
      this.conSense[idx] = sense as i32;
      this.conRhs[idx] = rhs;
      let base: i32 = idx * this.paramCap;
      for (let j: i32 = 0; j < this.paramCount; j += 1) {
        this.conCoeffs[base + j] = coeffs[j];
      }
    }
    this.conCount = idx + 1;
  }

  @alloc(ManualScratch)
  solve(outValues: f64*, outTotalWeightedDev: f64*): ReconcileStatus {
    let nP: i32 = this.paramCount;
    unsafe {
      if (nP == 0) {
        outTotalWeightedDev[0] = 0.0;
        return ReconcileStatus.Optimal;
      }
      for (let i: i32 = 0; i < nP; i += 1) {
        if (this.lb[i] > this.ub[i]) return ReconcileStatus.Infeasible;
      }
    }
    let nProps: i32 = this.propCount;
    let numStruct: i32 = nP + nProps * 2;
    let numRows: i32 = nProps + nP + this.conCount;
    let savedOff: usize = scratchMark();
    let status: ReconcileStatus = ReconcileStatus.Infeasible;

    unsafe {
      let rowType = scratchAlloc((numRows as usize) * 4) as i32*;
      let rowRhs = scratchAlloc((numRows as usize) * 8) as f64*;
      let rowMat = scratchAlloc(((numRows * numStruct) as usize) * 8) as f64*;
      for (let i: i32 = 0; i < numRows * numStruct; i += 1) rowMat[i] = 0.0;

      for (let d: i32 = 0; d < nProps; d += 1) {
        let pIdx: i32 = this.propParam[d];
        let posCol: i32 = nP + d * 2;
        rowType[d] = 0;
        rowRhs[d] = this.propVal[d] - this.lb[pIdx];
        rowMat[d * numStruct + pIdx] = 1.0;
        rowMat[d * numStruct + posCol] = -1.0;
        rowMat[d * numStruct + posCol + 1] = 1.0;
      }
      for (let i: i32 = 0; i < nP; i += 1) {
        let r: i32 = nProps + i;
        rowType[r] = 1;
        rowRhs[r] = this.ub[i] - this.lb[i];
        rowMat[r * numStruct + i] = 1.0;
      }
      for (let c: i32 = 0; c < this.conCount; c += 1) {
        let r: i32 = nProps + nP + c;
        let base: i32 = c * this.paramCap;
        let shift: f64 = 0.0;
        for (let j: i32 = 0; j < nP; j += 1) shift += this.conCoeffs[base + j] * this.lb[j];
        let effRhs: f64 = this.conRhs[c] - shift;
        let sense: i32 = this.conSense[c];
        if (sense == (ConstraintSense.SenseGe as i32)) {
          rowType[r] = 1;
          rowRhs[r] = -effRhs;
          for (let j: i32 = 0; j < nP; j += 1) rowMat[r * numStruct + j] = -this.conCoeffs[base + j];
        } else {
          rowType[r] = 0 if sense == (ConstraintSense.SenseEq as i32) else 1;
          rowRhs[r] = effRhs;
          for (let j: i32 = 0; j < nP; j += 1) rowMat[r * numStruct + j] = this.conCoeffs[base + j];
        }
      }

      let nSlack: i32 = 0;
      let nArt: i32 = 0;
      let needsArt = scratchAlloc((numRows as usize) * 4) as i32*;
      for (let r: i32 = 0; r < numRows; r += 1) {
        if (rowType[r] == 1) {
          nSlack += 1;
          if (rowRhs[r] >= -1.0e-9) { needsArt[r] = 0; }
          else { nArt += 1; needsArt[r] = 1; }
        } else {
          nArt += 1; needsArt[r] = 1;
        }
      }

      let nCols: i32 = numStruct + nSlack + nArt;
      let totCols: i32 = nCols + 1;
      let totRows: i32 = numRows + 1;
      let tab = scratchAlloc(((totRows * totCols) as usize) * 8) as f64*;
      let basic = scratchAlloc((numRows as usize) * 4) as i32*;
      for (let i: i32 = 0; i < totRows * totCols; i += 1) tab[i] = 0.0;

      let curSlack: i32 = numStruct;
      let curArt: i32 = numStruct + nSlack;
      for (let r: i32 = 0; r < numRows; r += 1) {
        let sign: f64 = 1.0;
        let rhs: f64 = rowRhs[r];
        if (rowType[r] == 1) {
          if (rhs >= -1.0e-9) {
            for (let c: i32 = 0; c < numStruct; c += 1) tab[r * totCols + c] = rowMat[r * numStruct + c];
            tab[r * totCols + curSlack] = 1.0;
            tab[r * totCols + nCols] = rhs if rhs > 0.0 else 0.0;
            basic[r] = curSlack; curSlack += 1;
          } else {
            sign = -1.0; rhs = -rhs;
            for (let c: i32 = 0; c < numStruct; c += 1) tab[r * totCols + c] = sign * rowMat[r * numStruct + c];
            tab[r * totCols + curSlack] = -1.0; curSlack += 1;
            tab[r * totCols + curArt] = 1.0;
            tab[r * totCols + nCols] = rhs;
            basic[r] = curArt; curArt += 1;
          }
        } else {
          if (rhs < -1.0e-9) { sign = -1.0; rhs = -rhs; }
          for (let c: i32 = 0; c < numStruct; c += 1) tab[r * totCols + c] = sign * rowMat[r * numStruct + c];
          tab[r * totCols + curArt] = 1.0;
          tab[r * totCols + nCols] = rhs if rhs > 0.0 else 0.0;
          basic[r] = curArt; curArt += 1;
        }
      }

      let nEligible: i32 = numStruct + nSlack;
      let maxIters: i32 = numRows * nCols * 2;
      if (maxIters < 500) maxIters = 500;
      let failed: bool = false;

      if (nArt > 0) {
        for (let r: i32 = 0; r < numRows; r += 1) {
          if (needsArt[r] != 0) {
            for (let c: i32 = 0; c < nEligible; c += 1) tab[numRows * totCols + c] = tab[numRows * totCols + c] - tab[r * totCols + c];
            tab[numRows * totCols + nCols] = tab[numRows * totCols + nCols] - tab[r * totCols + nCols];
          }
        }
        let conv1: bool = false;
        for (let it: i32 = 0; it < maxIters; it += 1) {
          let useBland: bool = it > 100;
          let enterCol: i32 = -1;
          let minCost: f64 = -1.0e-9;
          for (let c: i32 = 0; c < nEligible; c += 1) {
            let v: f64 = tab[numRows * totCols + c];
            if (v < -1.0e-9) {
              if (useBland) { enterCol = c; break; }
              if (v < minCost) { minCost = v; enterCol = c; }
            }
          }
          if (enterCol < 0) { conv1 = true; break; }
          let leaveRow: i32 = -1;
          let minRatio: f64 = 1.0e300;
          for (let r: i32 = 0; r < numRows; r += 1) {
            let a: f64 = tab[r * totCols + enterCol];
            if (a > 1.0e-9) {
              let rhsV: f64 = tab[r * totCols + nCols];
              let ratio: f64 = (rhsV if rhsV > 0.0 else 0.0) / a;
              if (ratio < minRatio - 1.0e-12) { minRatio = ratio; leaveRow = r; }
              else if (abs(ratio - minRatio) <= 1.0e-12 && leaveRow >= 0 && basic[r] < basic[leaveRow]) {
                minRatio = ratio; leaveRow = r;
              }
            }
          }
          if (leaveRow < 0) { conv1 = true; break; }
          dtSimplexPivot(tab, basic, numRows, totCols, leaveRow, enterCol);
        }
        if (!conv1) { status = ReconcileStatus.IterationLimit; failed = true; }
        else if (tab[numRows * totCols + nCols] < -1.0e-5) { status = ReconcileStatus.Infeasible; failed = true; }
        else {
          for (let r: i32 = 0; r < numRows; r += 1) {
            if (basic[r] >= nEligible) {
              if (abs(tab[r * totCols + nCols]) <= 1.0e-5) tab[r * totCols + nCols] = 0.0;
              for (let c: i32 = 0; c < nEligible; c += 1) {
                if (abs(tab[r * totCols + c]) > 1.0e-9) {
                  dtSimplexPivot(tab, basic, numRows, totCols, r, c);
                  break;
                }
              }
            }
          }
        }
      }

      if (!failed) {
        for (let c: i32 = 0; c <= nCols; c += 1) tab[numRows * totCols + c] = 0.0;
        for (let d: i32 = 0; d < nProps; d += 1) {
          let posCol: i32 = nP + d * 2;
          tab[numRows * totCols + posCol] = this.propWeight[d];
          tab[numRows * totCols + posCol + 1] = this.propWeight[d];
        }
        for (let r: i32 = 0; r < numRows; r += 1) {
          let bc: i32 = basic[r];
          let coef: f64 = tab[numRows * totCols + bc];
          if (abs(coef) > 1.0e-12) {
            for (let c: i32 = 0; c <= nCols; c += 1) {
              tab[numRows * totCols + c] = tab[numRows * totCols + c] - coef * tab[r * totCols + c];
            }
          }
        }
        let conv2: bool = false;
        for (let it: i32 = 0; it < maxIters; it += 1) {
          let useBland: bool = it > 100;
          let enterCol: i32 = -1;
          let minCost: f64 = -1.0e-9;
          for (let c: i32 = 0; c < nEligible; c += 1) {
            let v: f64 = tab[numRows * totCols + c];
            if (v < -1.0e-9) {
              if (useBland) { enterCol = c; break; }
              if (v < minCost) { minCost = v; enterCol = c; }
            }
          }
          if (enterCol < 0) { conv2 = true; break; }
          let leaveRow: i32 = -1;
          let minRatio: f64 = 1.0e300;
          for (let r: i32 = 0; r < numRows; r += 1) {
            let a: f64 = tab[r * totCols + enterCol];
            if (a > 1.0e-9) {
              let rhsV: f64 = tab[r * totCols + nCols];
              let ratio: f64 = (rhsV if rhsV > 0.0 else 0.0) / a;
              if (ratio < minRatio - 1.0e-12) { minRatio = ratio; leaveRow = r; }
              else if (abs(ratio - minRatio) <= 1.0e-12 && leaveRow >= 0 && basic[r] < basic[leaveRow]) {
                minRatio = ratio; leaveRow = r;
              }
            }
          }
          if (leaveRow < 0) { status = ReconcileStatus.Unbounded; failed = true; break; }
          dtSimplexPivot(tab, basic, numRows, totCols, leaveRow, enterCol);
        }
        if (!failed && !conv2) { status = ReconcileStatus.IterationLimit; failed = true; }
        if (!failed) {
          for (let i: i32 = 0; i < nP; i += 1) outValues[i] = this.lb[i];
          for (let r: i32 = 0; r < numRows; r += 1) {
            let col: i32 = basic[r];
            if (col >= 0 && col < nP) {
              let sv: f64 = tab[r * totCols + nCols];
              if (sv < 0.0) sv = 0.0;
              let v: f64 = this.lb[col] + sv;
              if (v < this.lb[col]) v = this.lb[col];
              if (v > this.ub[col]) v = this.ub[col];
              outValues[col] = v;
            }
          }
          let obj: f64 = -tab[numRows * totCols + nCols];
          outTotalWeightedDev[0] = obj if obj > 0.0 else 0.0;
          status = ReconcileStatus.Optimal;
        }
      }
    }
    scratchReset(savedOff);
    return status;
  }
}

function dtBufPushHtmlEscaped(buf: ByteBuffer, p: usize, len: i32): void {
  if (p == 0 || len <= 0) return;
  unsafe {
    let s = p as u8*;
    for (let i: i32 = 0; i < len; i += 1) {
      let ch: i32 = s[i] as i32;
      if (ch == 38) buf.writeString("&amp;" as u8*);
      else if (ch == 60) buf.writeString("&lt;" as u8*);
      else if (ch == 62) buf.writeString("&gt;" as u8*);
      else if (ch == 34) buf.writeString("&quot;" as u8*);
      else if (ch == 39) buf.writeString("&#039;" as u8*);
      else buf.writeByte(ch);
    }
  }
}

export class HtmlReporter {
  interner: DtStringInterner;
  titleId: i32;
  targetId: i32;
  timestampId: i32;

  stageCount: i32;
  stageCap: i32;
  stageNames: i32*;
  stagePassed: i32*;
  stageCertified: i32*;
  stageDurationMs: f64*;
  stageSummaries: i32*;

  violCount: i32;
  violCap: i32;
  violStageIdx: i32*;
  violMsgs: i32*;
  violStandards: i32*;
  violMargins: f64*;

  constructor(titlePtr: usize, titleLen: i32, targetPtr: usize, targetLen: i32, tsPtr: usize, tsLen: i32) {
    this.interner = new DtStringInterner(128, 8192);
    this.titleId = this.interner.intern(titlePtr, titleLen);
    this.targetId = this.interner.intern(targetPtr, targetLen);
    this.timestampId = this.interner.intern(tsPtr, tsLen);
    this.stageCount = 0; this.stageCap = 32;
    this.violCount = 0; this.violCap = 64;
    unsafe {
      this.stageNames = alloc((this.stageCap as usize) * 4) as i32*;
      this.stagePassed = alloc((this.stageCap as usize) * 4) as i32*;
      this.stageCertified = alloc((this.stageCap as usize) * 4) as i32*;
      this.stageDurationMs = alloc((this.stageCap as usize) * 8) as f64*;
      this.stageSummaries = alloc((this.stageCap as usize) * 4) as i32*;
      this.violStageIdx = alloc((this.violCap as usize) * 4) as i32*;
      this.violMsgs = alloc((this.violCap as usize) * 4) as i32*;
      this.violStandards = alloc((this.violCap as usize) * 4) as i32*;
      this.violMargins = alloc((this.violCap as usize) * 8) as f64*;
    }
  }

  static create(titlePtr: usize, titleLen: i32, targetPtr: usize, targetLen: i32, tsPtr: usize, tsLen: i32): HtmlReporter {
    return new HtmlReporter(titlePtr, titleLen, targetPtr, targetLen, tsPtr, tsLen);
  }

  addStage(namePtr: usize, nameLen: i32, passed: bool, certified: bool, durationMs: f64, summaryPtr: usize, summaryLen: i32): i32 {
    unsafe {
      if (this.stageCount >= this.stageCap) {
        let nc: i32 = this.stageCap * 2;
        let nn = alloc((nc as usize) * 4) as i32*;
        let np = alloc((nc as usize) * 4) as i32*;
        let nce = alloc((nc as usize) * 4) as i32*;
        let nd = alloc((nc as usize) * 8) as f64*;
        let ns = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.stageCount; i += 1) {
          nn[i] = this.stageNames[i]; np[i] = this.stagePassed[i];
          nce[i] = this.stageCertified[i]; nd[i] = this.stageDurationMs[i]; ns[i] = this.stageSummaries[i];
        }
        this.stageNames = nn; this.stagePassed = np; this.stageCertified = nce;
        this.stageDurationMs = nd; this.stageSummaries = ns; this.stageCap = nc;
      }
      let idx: i32 = this.stageCount;
      this.stageNames[idx] = this.interner.intern(namePtr, nameLen);
      this.stagePassed[idx] = 1 if passed else 0;
      this.stageCertified[idx] = 1 if certified else 0;
      this.stageDurationMs[idx] = durationMs;
      this.stageSummaries[idx] = this.interner.intern(summaryPtr, summaryLen);
      this.stageCount = idx + 1;
      return idx;
    }
  }

  addViolation(stageIdx: i32, stdPtr: usize, stdLen: i32, msgPtr: usize, msgLen: i32, margin: f64): void {
    unsafe {
      if (this.violCount >= this.violCap) {
        let nc: i32 = this.violCap * 2;
        let nsi = alloc((nc as usize) * 4) as i32*;
        let nms = alloc((nc as usize) * 4) as i32*;
        let nst = alloc((nc as usize) * 4) as i32*;
        let nma = alloc((nc as usize) * 8) as f64*;
        for (let i: i32 = 0; i < this.violCount; i += 1) {
          nsi[i] = this.violStageIdx[i]; nms[i] = this.violMsgs[i];
          nst[i] = this.violStandards[i]; nma[i] = this.violMargins[i];
        }
        this.violStageIdx = nsi; this.violMsgs = nms; this.violStandards = nst;
        this.violMargins = nma; this.violCap = nc;
      }
      let idx: i32 = this.violCount;
      this.violStageIdx[idx] = stageIdx;
      this.violStandards[idx] = this.interner.intern(stdPtr, stdLen) if (stdPtr != 0 && stdLen > 0) else -1;
      this.violMsgs[idx] = this.interner.intern(msgPtr, msgLen);
      this.violMargins[idx] = margin;
      this.violCount = idx + 1;
    }
  }

  generateHtml(outBuf: ByteBuffer): void {
    let passedCnt: i32 = 0;
    let certCnt: i32 = 0;
    let failCnt: i32 = 0;
    let totalDur: f64 = 0.0;
    unsafe {
      for (let i: i32 = 0; i < this.stageCount; i += 1) {
        if (this.stagePassed[i] != 0) passedCnt += 1;
        else failCnt += 1;
        if (this.stageCertified[i] != 0) certCnt += 1;
        totalDur += this.stageDurationMs[i];
      }
      let allPassed: bool = failCnt == 0;
      outBuf.writeString("<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"UTF-8\">\n<title>" as u8*);
      dtBufPushHtmlEscaped(outBuf, this.interner.getPtr(this.titleId), this.interner.getLen(this.titleId));
      outBuf.writeString("</title>\n</head>\n<body>\n<div class=\"header\"><h1>" as u8*);
      dtBufPushHtmlEscaped(outBuf, this.interner.getPtr(this.titleId), this.interner.getLen(this.titleId));
      outBuf.writeString("</h1><div>Target: " as u8*);
      dtBufPushHtmlEscaped(outBuf, this.interner.getPtr(this.targetId), this.interner.getLen(this.targetId));
      outBuf.writeString(" | Generated: " as u8*);
      dtBufPushHtmlEscaped(outBuf, this.interner.getPtr(this.timestampId), this.interner.getLen(this.timestampId));
      outBuf.writeString("</div><div class=\"overall-badge\">" as u8*);
      outBuf.writeString(("ALL CERTIFIED / PASSED" as u8*) if allPassed else ("VIOLATIONS DETECTED" as u8*));
      outBuf.writeString("</div></div>\n<div class=\"kpi-grid\"><span>Total:" as u8*);
      outBuf.writeDecimalI32(this.stageCount);
      outBuf.writeString("</span><span>Passed:" as u8*);
      outBuf.writeDecimalI32(passedCnt);
      outBuf.writeString("</span><span>Certified:" as u8*);
      outBuf.writeDecimalI32(certCnt);
      outBuf.writeString("</span><span>Violations:" as u8*);
      outBuf.writeDecimalI32(failCnt);
      outBuf.writeString("</span><span>DurationMs:" as u8*);
      dtBufPushF64Fixed(outBuf, totalDur, 1);
      outBuf.writeString("</span></div>\n" as u8*);
      for (let i: i32 = 0; i < this.stageCount; i += 1) {
        let badgeTxt: u8* = ("FAILED" as u8*) if this.stagePassed[i] == 0 else (("CERTIFIED" as u8*) if this.stageCertified[i] != 0 else ("PASSED" as u8*));
        outBuf.writeString("<div class=\"stage-card\"><span>" as u8*);
        outBuf.writeString(badgeTxt);
        outBuf.writeString("</span> <strong>" as u8*);
        dtBufPushHtmlEscaped(outBuf, this.interner.getPtr(this.stageNames[i]), this.interner.getLen(this.stageNames[i]));
        outBuf.writeString("</strong> (" as u8*);
        dtBufPushF64Fixed(outBuf, this.stageDurationMs[i], 1);
        outBuf.writeString(" ms)<div>" as u8*);
        dtBufPushHtmlEscaped(outBuf, this.interner.getPtr(this.stageSummaries[i]), this.interner.getLen(this.stageSummaries[i]));
        outBuf.writeString("</div>" as u8*);
        for (let v: i32 = 0; v < this.violCount; v += 1) {
          if (this.violStageIdx[v] != i) continue;
          outBuf.writeString("<div class=\"violation-item\">" as u8*);
          if (this.violStandards[v] >= 0) {
            outBuf.writeByte(91);
            dtBufPushHtmlEscaped(outBuf, this.interner.getPtr(this.violStandards[v]), this.interner.getLen(this.violStandards[v]));
            outBuf.writeString("] " as u8*);
          }
          dtBufPushHtmlEscaped(outBuf, this.interner.getPtr(this.violMsgs[v]), this.interner.getLen(this.violMsgs[v]));
          outBuf.writeString(" (margin: " as u8*);
          dtBufPushF64Fixed(outBuf, this.violMargins[v], 4);
          outBuf.writeString(")</div>" as u8*);
        }
        outBuf.writeString("</div>\n" as u8*);
      }
      outBuf.writeString("</body>\n</html>\n" as u8*);
    }
  }
}
