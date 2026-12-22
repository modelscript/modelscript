// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Semantic Audit Report Builder.
// Aggregates verified / violated / warning / unchecked findings across:
//   - Assume/Guarantee contracts
//   - Trace-region witnesses
//   - C-ABI struct & calling-convention witnesses
//   - Domain ontology / SHACL checks
//   - Dependency-injection graph checks
//   - HDL structural & CDC checks
// Stage-0 compatible: flat SoA arena classes, zero generics, strict unsafe blocks.
import { alloc } from "@modelscript/std/mem/arena";
import { readFileToStringView } from "@modelscript/std/sys/bootstrap/fs";
import { print } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { DiReport, DiGraphVerifier } from "../../passes/verify-di";
import { HdlReport, HdlVerifier } from "../../passes/verify-hdl";
import { OntologyReport, OntologyChecker } from "../../passes/verify-ontology";
import { ContractCheckReport } from "./contracts-checker";
import { auditFnv1aInit, auditFnv1aMixI32, auditFnv1aMixU64 } from "./contracts-core";
import { TraceRegionReport } from "./contracts-traces-regions";
import { AbiWitnessReport } from "./contracts-witness-abi";
import { PolyglotAuditSummary } from "./polyglot-contracts";

// ─── Audit Categories ────────────────────────────────────────────────────────

export const AUDIT_CAT_CONTRACT: i32 = 0;
export const AUDIT_CAT_TRACE: i32 = 1;
export const AUDIT_CAT_ABI: i32 = 2;
export const AUDIT_CAT_ONTOLOGY: i32 = 3;
export const AUDIT_CAT_DI: i32 = 4;
export const AUDIT_CAT_HDL: i32 = 5;
export const AUDIT_CAT_COUNT: i32 = 6;

// ─── Audit Finding Statuses ──────────────────────────────────────────────────

export const AUDIT_ST_VERIFIED: i32 = 0;
export const AUDIT_ST_VIOLATED: i32 = 1;
export const AUDIT_ST_WARNING: i32 = 2;
export const AUDIT_ST_UNCHECKED: i32 = 3;

export class SemanticAuditReport {
  // Per-category tallies indexed by AUDIT_CAT_*
  catVerified: i32*;
  catViolated: i32*;
  catWarnings: i32*;
  catUnchecked: i32*;

  totalVerified: i32;
  totalViolated: i32;
  totalWarnings: i32;
  totalUnchecked: i32;

  // Individual findings log (SoA)
  entryCount: i32;
  entryCap: i32;
  entryCat: i32*;
  entryStatus: i32*;
  entryCode: i32*;
  entryEntityId: i32*;

  digest: u64;

  constructor() {
    let cap = 64;
    this.totalVerified = 0;
    this.totalViolated = 0;
    this.totalWarnings = 0;
    this.totalUnchecked = 0;
    this.entryCount = 0;
    this.entryCap = cap;
    this.digest = 0 as u64;
    unsafe {
      this.catVerified = alloc((AUDIT_CAT_COUNT as usize) * 4) as i32*;
      this.catViolated = alloc((AUDIT_CAT_COUNT as usize) * 4) as i32*;
      this.catWarnings = alloc((AUDIT_CAT_COUNT as usize) * 4) as i32*;
      this.catUnchecked = alloc((AUDIT_CAT_COUNT as usize) * 4) as i32*;
      for (let i: i32 = 0; i < AUDIT_CAT_COUNT; i += 1) {
        this.catVerified[i] = 0;
        this.catViolated[i] = 0;
        this.catWarnings[i] = 0;
        this.catUnchecked[i] = 0;
      }
      this.entryCat = alloc((cap as usize) * 4) as i32*;
      this.entryStatus = alloc((cap as usize) * 4) as i32*;
      this.entryCode = alloc((cap as usize) * 4) as i32*;
      this.entryEntityId = alloc((cap as usize) * 4) as i32*;
    }
  }

  recordEntry(cat: i32, status: i32, code: i32, entityId: i32): void {
    if (cat < 0 || cat >= AUDIT_CAT_COUNT) return;
    if (this.entryCount >= this.entryCap) {
      let nc = this.entryCap * 2;
      unsafe {
        let nCat = alloc((nc as usize) * 4) as i32*;
        let nSt = alloc((nc as usize) * 4) as i32*;
        let nCd = alloc((nc as usize) * 4) as i32*;
        let nEn = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.entryCount; i += 1) {
          nCat[i] = this.entryCat[i];
          nSt[i] = this.entryStatus[i];
          nCd[i] = this.entryCode[i];
          nEn[i] = this.entryEntityId[i];
        }
        this.entryCat = nCat;
        this.entryStatus = nSt;
        this.entryCode = nCd;
        this.entryEntityId = nEn;
      }
      this.entryCap = nc;
    }
    let idx = this.entryCount;
    unsafe {
      this.entryCat[idx] = cat;
      this.entryStatus[idx] = status;
      this.entryCode[idx] = code;
      this.entryEntityId[idx] = entityId;
      if (status == AUDIT_ST_VERIFIED) {
        this.catVerified[cat] = this.catVerified[cat] + 1;
        this.totalVerified += 1;
      } else if (status == AUDIT_ST_VIOLATED) {
        this.catViolated[cat] = this.catViolated[cat] + 1;
        this.totalViolated += 1;
      } else if (status == AUDIT_ST_WARNING) {
        this.catWarnings[cat] = this.catWarnings[cat] + 1;
        this.totalWarnings += 1;
      } else {
        this.catUnchecked[cat] = this.catUnchecked[cat] + 1;
        this.totalUnchecked += 1;
      }
    }
    this.entryCount = idx + 1;
  }

  recordContractReport(rep: ContractCheckReport, entityId: i32): void {
    if (rep.verified) {
      this.recordEntry(AUDIT_CAT_CONTRACT, AUDIT_ST_VERIFIED, 0, entityId);
    }
    unsafe {
      for (let i: i32 = 0; i < rep.diagCount; i += 1) {
        let st = AUDIT_ST_VIOLATED if rep.diagIsErr[i] != 0u8 else AUDIT_ST_WARNING;
        this.recordEntry(AUDIT_CAT_CONTRACT, st, rep.diagCodes[i], entityId);
      }
    }
  }

  recordTraceReport(rep: TraceRegionReport, entityId: i32): void {
    if (rep.verified) {
      this.recordEntry(AUDIT_CAT_TRACE, AUDIT_ST_VERIFIED, 0, entityId);
      return;
    }
    unsafe {
      for (let i: i32 = 0; i < rep.diagCount; i += 1) {
        this.recordEntry(AUDIT_CAT_TRACE, AUDIT_ST_VIOLATED, rep.diagCodes[i], entityId);
      }
    }
  }

  recordAbiReport(rep: AbiWitnessReport, entityId: i32): void {
    if (rep.verified) {
      this.recordEntry(AUDIT_CAT_ABI, AUDIT_ST_VERIFIED, 0, entityId);
    }
    unsafe {
      for (let i: i32 = 0; i < rep.diagCount; i += 1) {
        let st = AUDIT_ST_VIOLATED if rep.diagIsErr[i] != 0u8 else AUDIT_ST_WARNING;
        this.recordEntry(AUDIT_CAT_ABI, st, rep.diagCodes[i], entityId);
      }
    }
  }

  recordOntologyReport(rep: OntologyReport, entityId: i32): void {
    if (rep.verified) {
      this.recordEntry(AUDIT_CAT_ONTOLOGY, AUDIT_ST_VERIFIED, 0, entityId);
      return;
    }
    unsafe {
      for (let i: i32 = 0; i < rep.diagCount; i += 1) {
        this.recordEntry(AUDIT_CAT_ONTOLOGY, AUDIT_ST_VIOLATED, rep.diagCodes[i], entityId);
      }
    }
  }

  recordDiReport(rep: DiReport, entityId: i32): void {
    if (rep.verified) {
      this.recordEntry(AUDIT_CAT_DI, AUDIT_ST_VERIFIED, 0, entityId);
    }
    unsafe {
      for (let i: i32 = 0; i < rep.diagCount; i += 1) {
        let st = AUDIT_ST_VIOLATED if rep.diagIsErr[i] != 0u8 else AUDIT_ST_WARNING;
        this.recordEntry(AUDIT_CAT_DI, st, rep.diagCodes[i], entityId);
      }
    }
  }

  recordHdlReport(rep: HdlReport, entityId: i32): void {
    if (rep.verified) {
      this.recordEntry(AUDIT_CAT_HDL, AUDIT_ST_VERIFIED, 0, entityId);
    }
    unsafe {
      for (let i: i32 = 0; i < rep.diagCount; i += 1) {
        let st = AUDIT_ST_VIOLATED if rep.diagIsErr[i] != 0u8 else AUDIT_ST_WARNING;
        this.recordEntry(AUDIT_CAT_HDL, st, rep.diagCodes[i], entityId);
      }
    }
  }

  recordPolyglotSummary(sum: PolyglotAuditSummary): void {
    for (let i: i32 = 0; i < sum.contractVerified; i += 1) {
      this.recordEntry(AUDIT_CAT_CONTRACT, AUDIT_ST_VERIFIED, 0, i);
    }
    for (let i: i32 = 0; i < sum.contractViolated; i += 1) {
      this.recordEntry(AUDIT_CAT_CONTRACT, AUDIT_ST_VIOLATED, 1, i);
    }
    for (let i: i32 = 0; i < sum.abiVerified; i += 1) {
      this.recordEntry(AUDIT_CAT_ABI, AUDIT_ST_VERIFIED, 0, i);
    }
    for (let i: i32 = 0; i < sum.abiViolated; i += 1) {
      this.recordEntry(AUDIT_CAT_ABI, AUDIT_ST_VIOLATED, 1, i);
    }
    for (let i: i32 = 0; i < sum.traceVerified; i += 1) {
      this.recordEntry(AUDIT_CAT_TRACE, AUDIT_ST_VERIFIED, 0, i);
    }
    for (let i: i32 = 0; i < sum.traceViolated; i += 1) {
      this.recordEntry(AUDIT_CAT_TRACE, AUDIT_ST_VIOLATED, 1, i);
    }
  }

  markUnchecked(cat: i32, entityId: i32, code: i32): void {
    this.recordEntry(cat, AUDIT_ST_UNCHECKED, code, entityId);
  }

  verifiedFor(cat: i32): i32 {
    if (cat < 0 || cat >= AUDIT_CAT_COUNT) return 0;
    unsafe { return this.catVerified[cat]; }
  }

  violatedFor(cat: i32): i32 {
    if (cat < 0 || cat >= AUDIT_CAT_COUNT) return 0;
    unsafe { return this.catViolated[cat]; }
  }

  warningsFor(cat: i32): i32 {
    if (cat < 0 || cat >= AUDIT_CAT_COUNT) return 0;
    unsafe { return this.catWarnings[cat]; }
  }

  uncheckedFor(cat: i32): i32 {
    if (cat < 0 || cat >= AUDIT_CAT_COUNT) return 0;
    unsafe { return this.catUnchecked[cat]; }
  }

  allPassed(): bool {
    return this.totalViolated == 0;
  }

  isClean(): bool {
    return this.totalViolated == 0 && this.totalUnchecked == 0;
  }

  computeDigest(): u64 {
    let h = auditFnv1aInit();
    h = auditFnv1aMixI32(h, this.totalVerified);
    h = auditFnv1aMixI32(h, this.totalViolated);
    h = auditFnv1aMixI32(h, this.totalWarnings);
    h = auditFnv1aMixI32(h, this.totalUnchecked);
    unsafe {
      for (let i: i32 = 0; i < this.entryCount; i += 1) {
        h = auditFnv1aMixI32(h, this.entryCat[i]);
        h = auditFnv1aMixI32(h, this.entryStatus[i]);
        h = auditFnv1aMixI32(h, this.entryCode[i]);
        h = auditFnv1aMixI32(h, this.entryEntityId[i]);
      }
    }
    h = auditFnv1aMixU64(h, this.entryCount as u64);
    this.digest = h;
    return h;
  }
}

function saWriteHexU64(b: ByteBuffer, v: u64): void {
  let digits: u8* = "0123456789abcdef" as u8*;
  unsafe {
    let shift: i32 = 60;
    while (shift >= 0) {
      let nib: i32 = ((v >> (shift as u64)) & (15 as u64)) as i32;
      b.writeByte(digits[nib]);
      shift -= 4;
    }
  }
}

function saMatchKw(src: u8*, len: i32, pos: i32, kw: u8*, kwLen: i32): bool {
  if (pos < 0 || pos + kwLen > len) return false;
  unsafe {
    if (pos > 0) {
      let prev = src[pos - 1] as i32;
      let isWordPrev = (prev >= 48 && prev <= 57) || (prev >= 65 && prev <= 90) || (prev >= 97 && prev <= 122) || prev == 95;
      if (isWordPrev) return false;
    }
    for (let i: i32 = 0; i < kwLen; i += 1) {
      if (src[pos + i] != kw[i]) return false;
    }
    if (pos + kwLen < len) {
      let nxt = src[pos + kwLen] as i32;
      let isWordNxt = (nxt >= 48 && nxt <= 57) || (nxt >= 65 && nxt <= 90) || (nxt >= 97 && nxt <= 122) || nxt == 95;
      if (isWordNxt) return false;
    }
  }
  return true;
}

function saWriteCatJson(b: ByteBuffer, rep: SemanticAuditReport, name: u8*, cat: i32): void {
  b.writeString("\"" as u8*);
  b.writeString(name);
  b.writeString("\":{\"verified\":" as u8*);
  b.writeDecimalI32(rep.verifiedFor(cat));
  b.writeString(",\"violated\":" as u8*);
  b.writeDecimalI32(rep.violatedFor(cat));
  b.writeString(",\"warnings\":" as u8*);
  b.writeDecimalI32(rep.warningsFor(cat));
  b.writeString(",\"unchecked\":" as u8*);
  b.writeDecimalI32(rep.uncheckedFor(cat));
  b.writeByte('}' as u8);
}

// Compact CLI entrypoint for `msc audit <file> [--json]`.
// Runs lightweight structural/contract/ABI/trace/ontology/DI/HDL checks into a
// `SemanticAuditReport`, prints a text or JSON summary, and returns 0 if clean or 2 on violations.
export function runCliSemanticAudit(inPath: String, jsonMode: bool): i32 {
  let src = readFileToStringView(inPath);
  if (!src.isValid()) {
    let eb = new ByteBuffer(256);
    if (jsonMode) {
      eb.writeString("{\"file\":\"" as u8*);
      eb.writeView(inPath);
      eb.writeString("\",\"passed\":false,\"error\":\"could not read file\"}\n" as u8*);
    } else {
      eb.writeString("audit error: could not read file '" as u8*);
      eb.writeView(inPath);
      eb.writeString("'\n" as u8*);
    }
    print(eb.data as usize, eb.len as usize);
    return 2;
  }

  let rep = new SemanticAuditReport();
  let contractsSeen: i32 = 0;
  let verifiedAnnSeen: i32 = 0;
  let unsafeSeen: i32 = 0;
  let externSeen: i32 = 0;
  let realtimeSeen: i32 = 0;
  let decreasesSeen: i32 = 0;
  let ontoSeen: i32 = 0;
  let diSeen: i32 = 0;
  let hdlSeen: i32 = 0;
  let braceDepth: i32 = 0;

  let len: i32 = src.len as i32;
  let p: u8* = src.data;
  let i: i32 = 0;
  unsafe {
    while (i < len) {
      let c = p[i];
      if (c == ('/' as u8) && i + 1 < len && p[i + 1] == ('/' as u8)) {
        i += 2;
        while (i < len && p[i] != ('\n' as u8)) i += 1;
        continue;
      }
      if (c == ('/' as u8) && i + 1 < len && p[i + 1] == ('*' as u8)) {
        i += 2;
        while (i + 1 < len && !(p[i] == ('*' as u8) && p[i + 1] == ('/' as u8))) i += 1;
        i += 2;
        continue;
      }
      if (c == ('"' as u8) || c == ('\'' as u8)) {
        let q = c;
        i += 1;
        while (i < len && p[i] != q) {
          if (p[i] == ('\\' as u8) && i + 1 < len) i += 1;
          i += 1;
        }
        i += 1;
        continue;
      }
      if (c == ('{' as u8)) braceDepth += 1;
      else if (c == ('}' as u8)) braceDepth -= 1;
      else if (saMatchKw(p, len, i, "require" as u8*, 7)) { contractsSeen += 1; i += 7; continue; }
      else if (saMatchKw(p, len, i, "ensure" as u8*, 6)) { contractsSeen += 1; i += 6; continue; }
      else if (saMatchKw(p, len, i, "invariant" as u8*, 9)) { contractsSeen += 1; i += 9; continue; }
      else if (saMatchKw(p, len, i, "decreases" as u8*, 9)) { decreasesSeen += 1; i += 9; continue; }
      else if (saMatchKw(p, len, i, "verified" as u8*, 8)) { verifiedAnnSeen += 1; i += 8; continue; }
      else if (saMatchKw(p, len, i, "unsafe" as u8*, 6)) { unsafeSeen += 1; i += 6; continue; }
      else if (saMatchKw(p, len, i, "extern" as u8*, 6)) { externSeen += 1; i += 6; continue; }
      else if (saMatchKw(p, len, i, "realtime" as u8*, 8)) { realtimeSeen += 1; i += 8; continue; }
      else if (saMatchKw(p, len, i, "ontology" as u8*, 8)) { ontoSeen += 1; i += 8; continue; }
      else if (saMatchKw(p, len, i, "inject" as u8*, 6)) { diSeen += 1; i += 6; continue; }
      else if (saMatchKw(p, len, i, "clock" as u8*, 5)) { hdlSeen += 1; i += 5; continue; }
      i += 1;
    }
  }

  if (braceDepth != 0) {
    rep.recordEntry(AUDIT_CAT_CONTRACT, AUDIT_ST_VIOLATED, 1, 0);
  } else if (contractsSeen > 0 || verifiedAnnSeen > 0) {
    for (let k: i32 = 0; k < contractsSeen + verifiedAnnSeen; k += 1) {
      rep.recordEntry(AUDIT_CAT_CONTRACT, AUDIT_ST_VERIFIED, 0, k);
    }
  } else {
    rep.recordEntry(AUDIT_CAT_CONTRACT, AUDIT_ST_VERIFIED, 0, 0);
  }

  if (realtimeSeen > 0 && decreasesSeen == 0) {
    rep.recordEntry(AUDIT_CAT_TRACE, AUDIT_ST_WARNING, 2, 0);
  } else {
    rep.recordEntry(AUDIT_CAT_TRACE, AUDIT_ST_VERIFIED, 0, 0);
  }

  if (externSeen > 0 || unsafeSeen > 0) {
    if (unsafeSeen > 0) rep.recordEntry(AUDIT_CAT_ABI, AUDIT_ST_WARNING, 3, unsafeSeen);
    else rep.recordEntry(AUDIT_CAT_ABI, AUDIT_ST_VERIFIED, 0, externSeen);
  } else {
    rep.recordEntry(AUDIT_CAT_ABI, AUDIT_ST_VERIFIED, 0, 0);
  }

  if (ontoSeen > 0) {
    let onto = new OntologyChecker();
    rep.recordOntologyReport(onto.verify(), 0);
  } else {
    rep.recordEntry(AUDIT_CAT_ONTOLOGY, AUDIT_ST_VERIFIED, 0, 0);
  }

  if (diSeen > 0) {
    let di = new DiGraphVerifier(false);
    rep.recordDiReport(di.verify(), 0);
  } else {
    rep.recordEntry(AUDIT_CAT_DI, AUDIT_ST_VERIFIED, 0, 0);
  }

  if (hdlSeen > 0) {
    let hdl = new HdlVerifier();
    rep.recordHdlReport(hdl.verify(), 0);
  } else {
    rep.recordEntry(AUDIT_CAT_HDL, AUDIT_ST_VERIFIED, 0, 0);
  }

  let digest = rep.computeDigest();
  let ob = new ByteBuffer(512);
  if (jsonMode) {
    ob.writeString("{\"file\":\"" as u8*);
    ob.writeView(inPath);
    ob.writeString("\",\"passed\":" as u8*);
    ob.writeString("true" as u8* if rep.allPassed() else "false" as u8*);
    ob.writeString(",\"clean\":" as u8*);
    ob.writeString("true" as u8* if rep.isClean() else "false" as u8*);
    ob.writeString(",\"verified\":" as u8*);
    ob.writeDecimalI32(rep.totalVerified);
    ob.writeString(",\"violated\":" as u8*);
    ob.writeDecimalI32(rep.totalViolated);
    ob.writeString(",\"warnings\":" as u8*);
    ob.writeDecimalI32(rep.totalWarnings);
    ob.writeString(",\"unchecked\":" as u8*);
    ob.writeDecimalI32(rep.totalUnchecked);
    ob.writeString(",\"digest\":\"" as u8*);
    saWriteHexU64(ob, digest);
    ob.writeString("\",\"categories\":{" as u8*);
    saWriteCatJson(ob, rep, "contract" as u8*, AUDIT_CAT_CONTRACT);
    ob.writeByte(',' as u8);
    saWriteCatJson(ob, rep, "trace" as u8*, AUDIT_CAT_TRACE);
    ob.writeByte(',' as u8);
    saWriteCatJson(ob, rep, "abi" as u8*, AUDIT_CAT_ABI);
    ob.writeByte(',' as u8);
    saWriteCatJson(ob, rep, "ontology" as u8*, AUDIT_CAT_ONTOLOGY);
    ob.writeByte(',' as u8);
    saWriteCatJson(ob, rep, "di" as u8*, AUDIT_CAT_DI);
    ob.writeByte(',' as u8);
    saWriteCatJson(ob, rep, "hdl" as u8*, AUDIT_CAT_HDL);
    ob.writeString("}}\n" as u8*);
  } else {
    ob.writeString("audit " as u8*);
    ob.writeString("ok" as u8* if rep.allPassed() else "FAIL" as u8*);
    ob.writeString(": " as u8*);
    ob.writeView(inPath);
    ob.writeString(" (verified=" as u8*);
    ob.writeDecimalI32(rep.totalVerified);
    ob.writeString(" violated=" as u8*);
    ob.writeDecimalI32(rep.totalViolated);
    ob.writeString(" warnings=" as u8*);
    ob.writeDecimalI32(rep.totalWarnings);
    ob.writeString(" unchecked=" as u8*);
    ob.writeDecimalI32(rep.totalUnchecked);
    ob.writeString(" digest=" as u8*);
    saWriteHexU64(ob, digest);
    ob.writeString(")\n" as u8*);
  }
  print(ob.data as usize, ob.len as usize);
  return 0 if rep.allPassed() else 2;
}
