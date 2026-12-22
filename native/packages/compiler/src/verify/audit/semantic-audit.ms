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
import { DiReport } from "../../passes/verify-di";
import { HdlReport } from "../../passes/verify-hdl";
import { OntologyReport } from "../../passes/verify-ontology";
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
