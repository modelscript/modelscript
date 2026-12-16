// SPDX-License-Identifier: AGPL-3.0-or-later
// Semantic Audit, Digital Thread & Systems Engineering Interop Suite:
// - Ontological Bisimulation Checker (bisimulation_checker.ts)
// - Semantic Blast-Radius Traversal (semantic_blast_radius.ts)
// - MCS-Driven Semantic Repair Synthesizer (semantic_repairs.ts)
// - Probabilistic Ontology & SIL Reliability Propagation (probabilistic_ontology.ts)
// - BFO/IOF Claim Store with SI Unit Normalization & Bound Repair (claim_store.ts)
// - OMG ReqIF 1.2 Requirement Nodes & SysML v2 / Modelica Export (reqif.ts)
// - N-Ary Digital Thread Hypergraph (thread_hypergraph.ts)
// - Multi-Disciplinary Trade Study Pareto & Weighted Scoring Engine (trade_study.ts)

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { clampF64, fabs, fmax, fmin, isFiniteF64, sqrtF64 } from "../math/elementary";
import { StdBuf, stdBufByte, stdBufI32, stdBufLen, stdBufSlice, stdBufStr } from "../text/buf";
import {
  StringInterner,
  stringInternerIntern,
  stringInternerLen,
  stringInternerNew,
  stringInternerPtr,
} from "../text/interner";

export newtype EntityId = i32;
export newtype ClaimId = i32;
export newtype ReqId = i32;
export newtype ThreadId = i32;
export newtype ThreadSlot = i32;

function emitF64Simple(bPtr: usize, val: f64): void {
  if (val < 0.0) {
    stdBufByte(bPtr, 45);
    val = -val;
  }
  let scaled: i64 = (val * 10000.0 + 0.5) as i64;
  let ip: i64 = scaled / 10000;
  let fp: i64 = scaled % 10000;
  stdBufI32(bPtr, ip as i32);
  if (fp > 0) {
    stdBufByte(bPtr, 46);
    if (fp < 1000) stdBufByte(bPtr, 48);
    if (fp < 100) stdBufByte(bPtr, 48);
    if (fp < 10) stdBufByte(bPtr, 48);
    stdBufI32(bPtr, fp as i32);
  }
}

// ============================================================================
// 1. Bisimulation Checker
// ============================================================================

export enum OntoCategory {
  CatUnknown = 0,
  Continuant = 1,
  Occurrent = 2,
}

export enum PhysicalDomain {
  DomNone = 0,
  Electrical = 1,
  MechanicalRotational = 2,
  MechanicalTranslational = 3,
  Hydraulic = 4,
  Thermal = 5,
}

export struct BisimulationReport {
  preserved: bool;
  preservationScore: f64;
  missingPortCount: i32;
  portDomainDriftCount: i32;
  droppedReqCount: i32;
  categoryDriftCount: i32;
  missingPorts: ptr<i32>;
  driftSrcPorts: ptr<i32>;
  driftTgtPorts: ptr<i32>;
  droppedReqSubjs: ptr<i32>;
  droppedReqObjs: ptr<i32>;
  driftSrcCats: ptr<i32>;
  driftTgtCats: ptr<i32>;

  fn create(cap: i32): ptr<BisimulationReport> {
    let c: i32 = cap > 8 ? cap : 32;
    let r: ptr<BisimulationReport> = stdAlloc(sizeof(BisimulationReport) as i32) as ptr<BisimulationReport>;
    r.preserved = true;
    r.preservationScore = 1.0;
    r.missingPortCount = 0;
    r.portDomainDriftCount = 0;
    r.droppedReqCount = 0;
    r.categoryDriftCount = 0;
    r.missingPorts = stdAlloc(c * 4) as ptr<i32>;
    r.driftSrcPorts = stdAlloc(c * 4) as ptr<i32>;
    r.driftTgtPorts = stdAlloc(c * 4) as ptr<i32>;
    r.droppedReqSubjs = stdAlloc(c * 4) as ptr<i32>;
    r.droppedReqObjs = stdAlloc(c * 4) as ptr<i32>;
    r.driftSrcCats = stdAlloc(c * 4) as ptr<i32>;
    r.driftTgtCats = stdAlloc(c * 4) as ptr<i32>;
    return r;
  }
}

export struct BisimulationChecker {
  srcPortIds: ptr<i32>;
  srcPortDoms: ptr<i32>;
  srcPortCount: i32;
  tgtPortIds: ptr<i32>;
  tgtPortDoms: ptr<i32>;
  tgtPortCount: i32;

  srcCatIds: ptr<i32>;
  srcCats: ptr<i32>;
  srcCatCount: i32;
  tgtCatIds: ptr<i32>;
  tgtCats: ptr<i32>;
  tgtCatCount: i32;

  srcReqSubj: ptr<i32>;
  srcReqObj: ptr<i32>;
  srcReqCount: i32;
  tgtReqSubj: ptr<i32>;
  tgtReqObj: ptr<i32>;
  tgtReqCount: i32;

  alignSrc: ptr<i32>;
  alignTgt: ptr<i32>;
  alignCount: i32;
  cap: i32;

  fn create(initCap: i32): ptr<BisimulationChecker> {
    let c: i32 = initCap > 16 ? initCap : 128;
    let bc: ptr<BisimulationChecker> = stdAlloc(sizeof(BisimulationChecker) as i32) as ptr<BisimulationChecker>;
    bc.cap = c;
    bc.srcPortIds = stdAlloc(c * 4) as ptr<i32>;
    bc.srcPortDoms = stdAlloc(c * 4) as ptr<i32>;
    bc.srcPortCount = 0;
    bc.tgtPortIds = stdAlloc(c * 4) as ptr<i32>;
    bc.tgtPortDoms = stdAlloc(c * 4) as ptr<i32>;
    bc.tgtPortCount = 0;
    bc.srcCatIds = stdAlloc(c * 4) as ptr<i32>;
    bc.srcCats = stdAlloc(c * 4) as ptr<i32>;
    bc.srcCatCount = 0;
    bc.tgtCatIds = stdAlloc(c * 4) as ptr<i32>;
    bc.tgtCats = stdAlloc(c * 4) as ptr<i32>;
    bc.tgtCatCount = 0;
    bc.srcReqSubj = stdAlloc(c * 4) as ptr<i32>;
    bc.srcReqObj = stdAlloc(c * 4) as ptr<i32>;
    bc.srcReqCount = 0;
    bc.tgtReqSubj = stdAlloc(c * 4) as ptr<i32>;
    bc.tgtReqObj = stdAlloc(c * 4) as ptr<i32>;
    bc.tgtReqCount = 0;
    bc.alignSrc = stdAlloc(c * 4) as ptr<i32>;
    bc.alignTgt = stdAlloc(c * 4) as ptr<i32>;
    bc.alignCount = 0;
    return bc;
  }

  fn addAlignment(self: ptr<BisimulationChecker>, srcId: i32, tgtId: i32): void {
    if (self.alignCount >= self.cap) return;
    self.alignSrc[self.alignCount] = srcId;
    self.alignTgt[self.alignCount] = tgtId;
    self.alignCount += 1;
  }

  fn addSourcePort(self: ptr<BisimulationChecker>, portId: i32, dom: PhysicalDomain): void {
    if (self.srcPortCount >= self.cap) return;
    self.srcPortIds[self.srcPortCount] = portId;
    self.srcPortDoms[self.srcPortCount] = dom as i32;
    self.srcPortCount += 1;
  }

  fn addTargetPort(self: ptr<BisimulationChecker>, portId: i32, dom: PhysicalDomain): void {
    if (self.tgtPortCount >= self.cap) return;
    self.tgtPortIds[self.tgtPortCount] = portId;
    self.tgtPortDoms[self.tgtPortCount] = dom as i32;
    self.tgtPortCount += 1;
  }

  fn addSourceCategory(self: ptr<BisimulationChecker>, entId: i32, cat: OntoCategory): void {
    if (self.srcCatCount >= self.cap) return;
    self.srcCatIds[self.srcCatCount] = entId;
    self.srcCats[self.srcCatCount] = cat as i32;
    self.srcCatCount += 1;
  }

  fn addTargetCategory(self: ptr<BisimulationChecker>, entId: i32, cat: OntoCategory): void {
    if (self.tgtCatCount >= self.cap) return;
    self.tgtCatIds[self.tgtCatCount] = entId;
    self.tgtCats[self.tgtCatCount] = cat as i32;
    self.tgtCatCount += 1;
  }

  fn addSourceReqLink(self: ptr<BisimulationChecker>, subjId: i32, objId: i32): void {
    if (self.srcReqCount >= self.cap) return;
    self.srcReqSubj[self.srcReqCount] = subjId;
    self.srcReqObj[self.srcReqCount] = objId;
    self.srcReqCount += 1;
  }

  fn addTargetReqLink(self: ptr<BisimulationChecker>, subjId: i32, objId: i32): void {
    if (self.tgtReqCount >= self.cap) return;
    self.tgtReqSubj[self.tgtReqCount] = subjId;
    self.tgtReqObj[self.tgtReqCount] = objId;
    self.tgtReqCount += 1;
  }

  fn resolveTarget(self: ptr<BisimulationChecker>, srcId: i32): i32 {
    for (let i: i32 = 0; i < self.alignCount; i += 1) {
      if (self.alignSrc[i] == srcId) return self.alignTgt[i];
    }
    return srcId;
  }

  fn check(self: ptr<BisimulationChecker>): ptr<BisimulationReport> {
    let rep: ptr<BisimulationReport> = BisimulationReport.create(self.cap);

    for (let i: i32 = 0; i < self.srcPortCount; i += 1) {
      let sp: i32 = self.srcPortIds[i];
      let sDom: i32 = self.srcPortDoms[i];
      let tpCand: i32 = self.resolveTarget(sp);
      let foundIdx: i32 = -1;
      for (let j: i32 = 0; j < self.tgtPortCount; j += 1) {
        if (self.tgtPortIds[j] == tpCand || self.tgtPortIds[j] == sp) {
          foundIdx = j;
          break;
        }
      }
      if (foundIdx < 0) {
        rep.missingPorts[rep.missingPortCount] = sp;
        rep.missingPortCount += 1;
      } else if (self.tgtPortDoms[foundIdx] != sDom) {
        rep.driftSrcPorts[rep.portDomainDriftCount] = sp;
        rep.driftTgtPorts[rep.portDomainDriftCount] = self.tgtPortIds[foundIdx];
        rep.portDomainDriftCount += 1;
      }
    }

    for (let i: i32 = 0; i < self.srcReqCount; i += 1) {
      let ss: i32 = self.resolveTarget(self.srcReqSubj[i]);
      let so: i32 = self.resolveTarget(self.srcReqObj[i]);
      let found: bool = false;
      for (let j: i32 = 0; j < self.tgtReqCount; j += 1) {
        if ((self.tgtReqSubj[j] == ss || self.tgtReqSubj[j] == self.srcReqSubj[i]) &&
            (self.tgtReqObj[j] == so || self.tgtReqObj[j] == self.srcReqObj[i])) {
          found = true;
          break;
        }
      }
      if (!found) {
        rep.droppedReqSubjs[rep.droppedReqCount] = self.srcReqSubj[i];
        rep.droppedReqObjs[rep.droppedReqCount] = self.srcReqObj[i];
        rep.droppedReqCount += 1;
      }
    }

    for (let i: i32 = 0; i < self.srcCatCount; i += 1) {
      let sid: i32 = self.srcCatIds[i];
      let sCat: i32 = self.srcCats[i];
      let tidCand: i32 = self.resolveTarget(sid);
      for (let j: i32 = 0; j < self.tgtCatCount; j += 1) {
        if (self.tgtCatIds[j] == tidCand || self.tgtCatIds[j] == sid) {
          if (self.tgtCats[j] != sCat && self.tgtCats[j] != (OntoCategory.CatUnknown as i32)) {
            rep.driftSrcCats[rep.categoryDriftCount] = sid;
            rep.driftTgtCats[rep.categoryDriftCount] = self.tgtCatIds[j];
            rep.categoryDriftCount += 1;
          }
          break;
        }
      }
    }

    let totalChecks: i32 = self.srcPortCount + self.srcReqCount + self.srcCatCount;
    if (totalChecks < 1) totalChecks = 1;
    let failures: i32 = rep.missingPortCount + rep.portDomainDriftCount + rep.droppedReqCount + rep.categoryDriftCount;
    rep.preserved = failures == 0;
    let score: f64 = ((totalChecks - failures) as f64) / (totalChecks as f64);
    rep.preservationScore = score > 0.0 ? score : 0.0;
    return rep;
  }
}

// ============================================================================
// 2. Semantic Blast-Radius Traversal
// ============================================================================

export enum SemNodeRole {
  Entity = 0,
  Requirement = 1,
  Component = 2,
  Port = 3,
}

export struct SemBlastReport {
  changedCount: i32;
  impactedReqCount: i32;
  impactedCompCount: i32;
  portDomainChangeCount: i32;
  changedIds: ptr<i32>;
  impactedReqs: ptr<i32>;
  impactedComps: ptr<i32>;

  fn create(cap: i32): ptr<SemBlastReport> {
    let c: i32 = cap > 16 ? cap : 64;
    let r: ptr<SemBlastReport> = stdAlloc(sizeof(SemBlastReport) as i32) as ptr<SemBlastReport>;
    r.changedCount = 0;
    r.impactedReqCount = 0;
    r.impactedCompCount = 0;
    r.portDomainChangeCount = 0;
    r.changedIds = stdAlloc(c * 4) as ptr<i32>;
    r.impactedReqs = stdAlloc(c * 4) as ptr<i32>;
    r.impactedComps = stdAlloc(c * 4) as ptr<i32>;
    return r;
  }

  fn formatSummary(self: ptr<SemBlastReport>, buf: ptr<StdBuf>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let start: i32 = stdBufLen(bPtr);
    stdBufStr(bPtr, "SemanticBlastRadius changed=" as ptr<u8>);
    stdBufI32(bPtr, self.changedCount);
    stdBufStr(bPtr, " portChanges=" as ptr<u8>);
    stdBufI32(bPtr, self.portDomainChangeCount);
    stdBufStr(bPtr, " impactedComps=" as ptr<u8>);
    stdBufI32(bPtr, self.impactedCompCount);
    stdBufStr(bPtr, " impactedReqs=" as ptr<u8>);
    stdBufI32(bPtr, self.impactedReqCount);
    stdBufByte(bPtr, 10);
    return stdBufLen(bPtr) - start;
  }
}

@no_gc
function saContainsI32(arr: ptr<i32>, cnt: i32, val: i32): bool {
  for (let i: i32 = 0; i < cnt; i += 1) {
    if (arr[i] == val) return true;
  }
  return false;
}

export struct SemanticBlastRadius {
  scratch: ptr<ScratchPool>;
  edgeFrom: ptr<i32>;
  edgeTo: ptr<i32>;
  edgeCount: i32;
  roleIds: ptr<i32>;
  roles: ptr<i32>;
  roleCount: i32;
  basePortIds: ptr<i32>;
  basePortDoms: ptr<i32>;
  basePortCount: i32;
  headPortIds: ptr<i32>;
  headPortDoms: ptr<i32>;
  headPortCount: i32;
  changedSeeds: ptr<i32>;
  changedSeedCount: i32;
  cap: i32;

  fn create(initCap: i32): ptr<SemanticBlastRadius> {
    let c: i32 = initCap > 32 ? initCap : 256;
    let s: ptr<SemanticBlastRadius> = stdAlloc(sizeof(SemanticBlastRadius) as i32) as ptr<SemanticBlastRadius>;
    s.scratch = scratchPoolNew(8192);
    s.cap = c;
    s.edgeFrom = stdAlloc(c * 4) as ptr<i32>;
    s.edgeTo = stdAlloc(c * 4) as ptr<i32>;
    s.edgeCount = 0;
    s.roleIds = stdAlloc(c * 4) as ptr<i32>;
    s.roles = stdAlloc(c * 4) as ptr<i32>;
    s.roleCount = 0;
    s.basePortIds = stdAlloc(c * 4) as ptr<i32>;
    s.basePortDoms = stdAlloc(c * 4) as ptr<i32>;
    s.basePortCount = 0;
    s.headPortIds = stdAlloc(c * 4) as ptr<i32>;
    s.headPortDoms = stdAlloc(c * 4) as ptr<i32>;
    s.headPortCount = 0;
    s.changedSeeds = stdAlloc(c * 4) as ptr<i32>;
    s.changedSeedCount = 0;
    return s;
  }

  fn addSemanticEdge(self: ptr<SemanticBlastRadius>, a: i32, b: i32): void {
    if (self.edgeCount >= self.cap) return;
    self.edgeFrom[self.edgeCount] = a;
    self.edgeTo[self.edgeCount] = b;
    self.edgeCount += 1;
  }

  fn setNodeRole(self: ptr<SemanticBlastRadius>, nodeId: i32, role: SemNodeRole): void {
    if (self.roleCount >= self.cap) return;
    self.roleIds[self.roleCount] = nodeId;
    self.roles[self.roleCount] = role as i32;
    self.roleCount += 1;
  }

  fn addBasePort(self: ptr<SemanticBlastRadius>, portId: i32, dom: PhysicalDomain): void {
    if (self.basePortCount >= self.cap) return;
    self.basePortIds[self.basePortCount] = portId;
    self.basePortDoms[self.basePortCount] = dom as i32;
    self.basePortCount += 1;
  }

  fn addHeadPort(self: ptr<SemanticBlastRadius>, portId: i32, dom: PhysicalDomain): void {
    if (self.headPortCount >= self.cap) return;
    self.headPortIds[self.headPortCount] = portId;
    self.headPortDoms[self.headPortCount] = dom as i32;
    self.headPortCount += 1;
  }

  fn markChanged(self: ptr<SemanticBlastRadius>, symId: i32): void {
    if (self.changedSeedCount >= self.cap) return;
    self.changedSeeds[self.changedSeedCount] = symId;
    self.changedSeedCount += 1;
  }

  fn compute(self: ptr<SemanticBlastRadius>): ptr<SemBlastReport> {
    let rep: ptr<SemBlastReport> = SemBlastReport.create(self.cap);
    let sc: ScratchScope = scratchScope(self.scratch);
    with (sc) {
      let visited: ptr<i32> = sc.allocI32(self.cap);
      let visCount: i32 = 0;
      let queue: ptr<i32> = sc.allocI32(self.cap);
      let qHead: i32 = 0;
      let qTail: i32 = 0;

      for (let i: i32 = 0; i < self.changedSeedCount; i += 1) {
        let s: i32 = self.changedSeeds[i];
        if (!saContainsI32(visited, visCount, s) && visCount < self.cap) {
          visited[visCount] = s;
          visCount += 1;
          queue[qTail] = s;
          qTail += 1;
          rep.changedIds[rep.changedCount] = s;
          rep.changedCount += 1;
        }
      }

      // Detect port domain changes between base and head
      for (let i: i32 = 0; i < self.basePortCount; i += 1) {
        let pid: i32 = self.basePortIds[i];
        let bDom: i32 = self.basePortDoms[i];
        let hDom: i32 = -1;
        for (let j: i32 = 0; j < self.headPortCount; j += 1) {
          if (self.headPortIds[j] == pid) {
            hDom = self.headPortDoms[j];
            break;
          }
        }
        if (hDom != bDom) {
          rep.portDomainChangeCount += 1;
          if (!saContainsI32(visited, visCount, pid) && visCount < self.cap) {
            visited[visCount] = pid;
            visCount += 1;
            queue[qTail] = pid;
            qTail += 1;
            rep.changedIds[rep.changedCount] = pid;
            rep.changedCount += 1;
          }
        }
      }

      // Undirected BFS across semantic relation edges
      while (qHead < qTail) {
        let cur: i32 = queue[qHead];
        qHead += 1;
        for (let e: i32 = 0; e < self.edgeCount; e += 1) {
          let nxt: i32 = -1;
          if (self.edgeFrom[e] == cur) nxt = self.edgeTo[e];
          else if (self.edgeTo[e] == cur) nxt = self.edgeFrom[e];
          if (nxt >= 0) {
            if (!saContainsI32(visited, visCount, nxt) && visCount < self.cap) {
              visited[visCount] = nxt;
              visCount += 1;
              queue[qTail] = nxt;
              qTail += 1;
            }
          }
        }
      }

      for (let i: i32 = 0; i < visCount; i += 1) {
        let nid: i32 = visited[i];
        for (let r: i32 = 0; r < self.roleCount; r += 1) {
          if (self.roleIds[r] == nid) {
            let role: SemNodeRole = self.roles[r] as SemNodeRole;
            match (role) {
              Requirement => {
                rep.impactedReqs[rep.impactedReqCount] = nid;
                rep.impactedReqCount += 1;
              },
              Component => {
                rep.impactedComps[rep.impactedCompCount] = nid;
                rep.impactedCompCount += 1;
              },
              _ => {},
            }
          }
        }
      }
    }
    return rep;
  }
}

// ============================================================================
// 3. Semantic Repairs
// ============================================================================

export enum RepairKind {
  InsertTransducer = 0,
  SplitTwin = 1,
  AlignCategory = 2,
  AddUnit = 3,
}

export enum RepairLang {
  LangModelica = 0,
  LangSysML2 = 1,
  LangGeneric = 2,
}

export struct SemanticRepair {
  kind: RepairKind;
  isPreferred: bool;
  blockNamePtr: usize;
  blockNameLen: i32;
  snippetPtr: usize;
  snippetLen: i32;

  fn formatToBuf(self: ptr<SemanticRepair>, buf: ptr<StdBuf>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let start: i32 = stdBufLen(bPtr);
    if (self.blockNamePtr != 0 && self.blockNameLen > 0) {
      stdBufSlice(bPtr, self.blockNamePtr, self.blockNameLen);
      stdBufStr(bPtr, ": " as ptr<u8>);
    }
    if (self.snippetPtr != 0 && self.snippetLen > 0) {
      stdBufSlice(bPtr, self.snippetPtr, self.snippetLen);
    }
    return stdBufLen(bPtr) - start;
  }
}

function strLenBytes(s: ptr<u8>): i32 {
  let len: i32 = 0;
  while (s[len] != (0 as u8)) len += 1;
  return len;
}

export fn synthesizeSemanticRepairs(
  domainMask: i32,
  hasBfoSplit: bool,
  currentLang: RepairLang,
  authLang: RepairLang,
  outRepairs: ptr<SemanticRepair>,
  maxOut: i32
): i32 {
  if ((outRepairs as usize) == 0 || maxOut <= 0) return 0;
  let cnt: i32 = 0;
  let domCount: i32 = 0;
  let hasElec: bool = (domainMask & (1 << (PhysicalDomain.Electrical as i32))) != 0;
  let hasRot: bool = (domainMask & (1 << (PhysicalDomain.MechanicalRotational as i32))) != 0;
  let hasTrans: bool = (domainMask & (1 << (PhysicalDomain.MechanicalTranslational as i32))) != 0;
  let hasHyd: bool = (domainMask & (1 << (PhysicalDomain.Hydraulic as i32))) != 0;
  let hasTherm: bool = (domainMask & (1 << (PhysicalDomain.Thermal as i32))) != 0;
  if (hasElec) domCount += 1;
  if (hasRot) domCount += 1;
  if (hasTrans) domCount += 1;
  if (hasHyd) domCount += 1;
  if (hasTherm) domCount += 1;

  if (domCount >= 2 && cnt < maxOut) {
    let r: ptr<SemanticRepair> = (&outRepairs[cnt]) as ptr<SemanticRepair>;
    r.kind = RepairKind.InsertTransducer;
    r.isPreferred = true;
    let bs: ptr<u8> = "IOF.DomainCouplingTransducer" as ptr<u8>;
    if (hasElec && hasRot) {
      bs = "Modelica.Electrical.Analog.Basic.EMF" as ptr<u8>;
    } else if (hasElec && hasTrans) {
      bs = "Modelica.Electrical.Analog.Basic.TranslationalEMF" as ptr<u8>;
    } else if (hasElec && hasHyd) {
      bs = "Modelica.Fluid.Machines.ControlledPump" as ptr<u8>;
    } else if (hasElec && hasTherm) {
      bs = "Modelica.Electrical.Analog.Basic.HeatingResistor" as ptr<u8>;
    }
    r.blockNamePtr = bs as usize;
    r.blockNameLen = strLenBytes(bs);
    let sn: ptr<u8> = "DomainCouplingTransducer couplingTransducer;" as ptr<u8>;
    match (currentLang) {
      LangSysML2 => {
        sn = "part couplingTransducer : DomainCouplingTransducer;" as ptr<u8>;
      },
      _ => {},
    }
    r.snippetPtr = sn as usize;
    r.snippetLen = strLenBytes(sn);
    cnt += 1;
  }

  if (hasBfoSplit && domCount < 2 && cnt < maxOut) {
    let r: ptr<SemanticRepair> = (&outRepairs[cnt]) as ptr<SemanticRepair>;
    r.kind = RepairKind.SplitTwin;
    r.isPreferred = currentLang != authLang;
    let bs: ptr<u8> = "BFO.SplitContinuantOccurrent" as ptr<u8>;
    r.blockNamePtr = bs as usize;
    r.blockNameLen = strLenBytes(bs);
    let sn: ptr<u8> = "model ComponentRealization end ComponentRealization;" as ptr<u8>;
    match (currentLang) {
      LangSysML2 => {
        sn = "part componentRealization { perform action behaviorExecution; }" as ptr<u8>;
      },
      _ => {},
    }
    r.snippetPtr = sn as usize;
    r.snippetLen = strLenBytes(sn);
    cnt += 1;
  }
  return cnt;
}

// ============================================================================
// 4. Probabilistic Ontology & SIL Classification
// ============================================================================

export enum SilRating {
  QM = 0,
  Sil1 = 1,
  Sil2 = 2,
  Sil3 = 3,
  Sil4 = 4,
}

export struct SystemReliabilityReport {
  rootSystemId: i32;
  failureProbability: f64;
  reliability: f64;
  reliabilityMin: f64;
  reliabilityMax: f64;
  silRating: SilRating;
  evaluatedComponents: i32;
}

@no_gc
export fn classifySil(pf: f64): SilRating {
  if (pf <= 1e-4) return SilRating.Sil4;
  if (pf <= 1e-3) return SilRating.Sil3;
  if (pf <= 1e-2) return SilRating.Sil2;
  if (pf <= 1e-1) return SilRating.Sil1;
  return SilRating.QM;
}

export struct ProbabilisticOntology {
  scratch: ptr<ScratchPool>;
  partParent: ptr<i32>;
  partChild: ptr<i32>;
  partCount: i32;
  redA: ptr<i32>;
  redB: ptr<i32>;
  redCount: i32;
  failEntity: ptr<i32>;
  failP: ptr<f64>;
  failLo: ptr<f64>;
  failHi: ptr<f64>;
  failCount: i32;
  cap: i32;

  fn create(initCap: i32): ptr<ProbabilisticOntology> {
    let c: i32 = initCap > 16 ? initCap : 128;
    let p: ptr<ProbabilisticOntology> = stdAlloc(sizeof(ProbabilisticOntology) as i32) as ptr<ProbabilisticOntology>;
    p.scratch = scratchPoolNew(4096);
    p.cap = c;
    p.partParent = stdAlloc(c * 4) as ptr<i32>;
    p.partChild = stdAlloc(c * 4) as ptr<i32>;
    p.partCount = 0;
    p.redA = stdAlloc(c * 4) as ptr<i32>;
    p.redB = stdAlloc(c * 4) as ptr<i32>;
    p.redCount = 0;
    p.failEntity = stdAlloc(c * 4) as ptr<i32>;
    p.failP = stdAlloc(c * 8) as ptr<f64>;
    p.failLo = stdAlloc(c * 8) as ptr<f64>;
    p.failHi = stdAlloc(c * 8) as ptr<f64>;
    p.failCount = 0;
    return p;
  }

  fn addHasPart(self: ptr<ProbabilisticOntology>, parentId: i32, childId: i32): void {
    if (self.partCount >= self.cap) return;
    self.partParent[self.partCount] = parentId;
    self.partChild[self.partCount] = childId;
    self.partCount += 1;
  }

  fn addRedundantWith(self: ptr<ProbabilisticOntology>, unitA: i32, unitB: i32): void {
    if (self.redCount >= self.cap) return;
    self.redA[self.redCount] = unitA;
    self.redB[self.redCount] = unitB;
    self.redCount += 1;
  }

  fn setFailureProb(self: ptr<ProbabilisticOntology>, entityId: i32, pf: f64, halfWidth: f64): void {
    for (let i: i32 = 0; i < self.failCount; i += 1) {
      if (self.failEntity[i] == entityId) {
        self.failP[i] = clampF64(pf, 0.0, 1.0);
        self.failLo[i] = clampF64(pf - halfWidth, 0.0, 1.0);
        self.failHi[i] = clampF64(pf + halfWidth, 0.0, 1.0);
        return;
      }
    }
    if (self.failCount >= self.cap) return;
    let idx: i32 = self.failCount;
    self.failEntity[idx] = entityId;
    self.failP[idx] = clampF64(pf, 0.0, 1.0);
    self.failLo[idx] = clampF64(pf - halfWidth, 0.0, 1.0);
    self.failHi[idx] = clampF64(pf + halfWidth, 0.0, 1.0);
    self.failCount = idx + 1;
  }

  fn findFailureIdx(self: ptr<ProbabilisticOntology>, entityId: i32): i32 {
    for (let i: i32 = 0; i < self.failCount; i += 1) {
      if (self.failEntity[i] == entityId) return i;
    }
    return -1;
  }

  fn propagate(self: ptr<ProbabilisticOntology>, rootSystemId: i32): ptr<SystemReliabilityReport> {
    let rep: ptr<SystemReliabilityReport> = stdAlloc(sizeof(SystemReliabilityReport) as i32) as ptr<SystemReliabilityReport>;
    rep.rootSystemId = rootSystemId;
    let rPoint: f64 = 1.0;
    let rMin: f64 = 1.0;
    let rMax: f64 = 1.0;
    let evalCnt: i32 = 0;

    let sc: ScratchScope = scratchScope(self.scratch);
    with (sc) {
      let visited: ptr<i32> = sc.allocI32(self.cap);
      let visCnt: i32 = 0;
      let queue: ptr<i32> = sc.allocI32(self.cap);
      let qHead: i32 = 0;
      let qTail: i32 = 0;
      let leaves: ptr<i32> = sc.allocI32(self.cap);
      let leafCnt: i32 = 0;

      visited[0] = rootSystemId;
      visCnt = 1;
      queue[0] = rootSystemId;
      qTail = 1;

      while (qHead < qTail) {
        let cur: i32 = queue[qHead];
        qHead += 1;
        let childFound: i32 = 0;
        for (let i: i32 = 0; i < self.partCount; i += 1) {
          if (self.partParent[i] == cur) {
            childFound += 1;
            let ch: i32 = self.partChild[i];
            let seen: bool = false;
            for (let k: i32 = 0; k < visCnt; k += 1) {
              if (visited[k] == ch) { seen = true; break; }
            }
            if (!seen && visCnt < self.cap) {
              visited[visCnt] = ch;
              visCnt += 1;
              queue[qTail] = ch;
              qTail += 1;
            }
          }
        }
        if (childFound == 0 && cur != rootSystemId && leafCnt < self.cap) {
          leaves[leafCnt] = cur;
          leafCnt += 1;
        }
      }

      if (leafCnt == 0) {
        leaves[0] = rootSystemId;
        leafCnt = 1;
      }
      evalCnt = leafCnt;

      let handled: ptr<u8> = sc.allocU8(leafCnt);
      for (let i: i32 = 0; i < leafCnt; i += 1) handled[i] = 0 as u8;

      for (let i: i32 = 0; i < leafCnt; i += 1) {
        if (handled[i] != (0 as u8)) continue;
        handled[i] = 1 as u8;
        let node: i32 = leaves[i];

        let pPar: f64 = 1.0;
        let loPar: f64 = 1.0;
        let hiPar: f64 = 1.0;

        let fi0: i32 = self.findFailureIdx(node);
        if (fi0 >= 0) {
          pPar = pPar * self.failP[fi0];
          loPar = loPar * self.failLo[fi0];
          hiPar = hiPar * self.failHi[fi0];
        } else {
          pPar = 0.0;
          loPar = 0.0;
          hiPar = 0.0;
        }

        // Group directly redundant partners within the leaves
        for (let j: i32 = i + 1; j < leafCnt; j += 1) {
          if (handled[j] != (0 as u8)) continue;
          let other: i32 = leaves[j];
          let isRed: bool = false;
          for (let r: i32 = 0; r < self.redCount; r += 1) {
            if ((self.redA[r] == node && self.redB[r] == other) || (self.redB[r] == node && self.redA[r] == other)) {
              isRed = true;
              break;
            }
          }
          if (isRed) {
            handled[j] = 1 as u8;
            let fj: i32 = self.findFailureIdx(other);
            if (fj >= 0) {
              pPar = pPar * self.failP[fj];
              loPar = loPar * self.failLo[fj];
              hiPar = hiPar * self.failHi[fj];
            } else {
              pPar = 0.0;
              loPar = 0.0;
              hiPar = 0.0;
            }
          }
        }

        rPoint = rPoint * (1.0 - pPar);
        rMin = rMin * (1.0 - hiPar);
        rMax = rMax * (1.0 - loPar);
      }
    }

    let pf: f64 = clampF64(1.0 - rPoint, 0.0, 1.0);
    rep.failureProbability = pf;
    rep.reliability = clampF64(rPoint, 0.0, 1.0);
    rep.reliabilityMin = clampF64(rMin, 0.0, 1.0);
    rep.reliabilityMax = clampF64(rMax, 0.0, 1.0);
    rep.silRating = classifySil(pf);
    rep.evaluatedComponents = evalCnt;
    return rep;
  }
}

// ============================================================================
// 5. Claim Store
// ============================================================================

export enum ClaimKind {
  Bound = 0,
  Temporal = 1,
  Spatial = 2,
  Ontological = 3,
  Regulatory = 4,
}

export enum ClaimOp {
  OpLe = 0,
  OpGe = 1,
  OpEq = 2,
  OpNe = 3,
  OpLt = 4,
  OpGt = 5,
  OpIn = 6,
}

export enum ClaimStatus {
  Pass = 0,
  Conflict = 1,
  Stale = 2,
  Ungrounded = 3,
  Waived = 4,
}

export enum ClaimUnit {
  UnitNone = 0,
  Sec = 1,
  Ms = 2,
  Volt = 3,
  Mv = 4,
  Kv = 5,
  Amp = 6,
  Ma = 7,
  Watt = 8,
  Kw = 9,
  Ohm = 10,
  Kohm = 11,
  Kelvin = 12,
  Celsius = 13,
  Fahrenheit = 14,
  Meter = 15,
  Mm = 16,
  Kg = 17,
  Newton = 18,
  Pa = 19,
  Bar = 20,
  Psi = 21,
  Hz = 22,
  Percent = 23,
}

@no_gc
export fn claimUnitSiDim(u: ClaimUnit): i32 {
  let d: i32 = 0;
  match (u) {
    Sec => { d = 1; }, Ms => { d = 1; },
    Volt => { d = 2; }, Mv => { d = 2; }, Kv => { d = 2; },
    Amp => { d = 3; }, Ma => { d = 3; },
    Watt => { d = 4; }, Kw => { d = 4; },
    Ohm => { d = 5; }, Kohm => { d = 5; },
    Kelvin => { d = 6; }, Celsius => { d = 6; }, Fahrenheit => { d = 6; },
    Meter => { d = 7; }, Mm => { d = 7; },
    Kg => { d = 8; },
    Newton => { d = 9; },
    Pa => { d = 10; }, Bar => { d = 10; }, Psi => { d = 10; },
    Hz => { d = 11; },
    Percent => { d = 12; },
    UnitNone => { d = 0; },
  }
  return d;
}

@no_gc
export fn claimNormalizeUnitValue(val: f64, u: ClaimUnit): f64 {
  let out: f64 = val;
  match (u) {
    UnitNone => { out = val; },
    Sec => { out = val; },
    Ms => { out = val * 1e-3; },
    Volt => { out = val; },
    Mv => { out = val * 1e-3; },
    Kv => { out = val * 1e3; },
    Amp => { out = val; },
    Ma => { out = val * 1e-3; },
    Watt => { out = val; },
    Kw => { out = val * 1e3; },
    Ohm => { out = val; },
    Kohm => { out = val * 1e3; },
    Kelvin => { out = val; },
    Celsius => { out = val + 273.15; },
    Fahrenheit => { out = ((val - 32.0) * 5.0) / 9.0 + 273.15; },
    Meter => { out = val; },
    Mm => { out = val * 1e-3; },
    Kg => { out = val; },
    Newton => { out = val; },
    Pa => { out = val; },
    Bar => { out = val * 1e5; },
    Psi => { out = val * 6894.757293168; },
    Hz => { out = val; },
    Percent => { out = val * 0.01; },
  }
  return out;
}

@no_gc
export fn claimConvertUnitValue(val: f64, fromU: ClaimUnit, toU: ClaimUnit, outOk: ptr<u8>): f64 {
  if (fromU == toU || fromU == ClaimUnit.UnitNone || toU == ClaimUnit.UnitNone) {
    if ((outOk as usize) != 0) outOk[0] = 1 as u8;
    return val;
  }
  if (claimUnitSiDim(fromU) != claimUnitSiDim(toU)) {
    if ((outOk as usize) != 0) outOk[0] = 0 as u8;
    return 0.0;
  }
  let siVal: f64 = claimNormalizeUnitValue(val, fromU);
  let siZero: f64 = claimNormalizeUnitValue(0.0, toU);
  let siOne: f64 = claimNormalizeUnitValue(1.0, toU);
  let scale: f64 = siOne - siZero;
  if (scale == 0.0) {
    if ((outOk as usize) != 0) outOk[0] = 0 as u8;
    return 0.0;
  }
  if ((outOk as usize) != 0) outOk[0] = 1 as u8;
  return (siVal - siZero) / scale;
}

@no_gc
export fn claimEvaluateScalar(observed: f64, op: ClaimOp, target: f64, targetMax: f64): bool {
  let pass: bool = true;
  match (op) {
    OpLe => { pass = observed <= target; },
    OpLt => { pass = observed < target; },
    OpGe => { pass = observed >= target; },
    OpGt => { pass = observed > target; },
    OpEq => {
      let scale: f64 = fmax(1.0, fabs(target));
      pass = fabs(observed - target) <= 1e-6 * scale;
    },
    OpNe => { pass = observed != target; },
    OpIn => { pass = observed >= target && observed <= targetMax; },
  }
  return pass;
}

@no_gc
export fn claimEvaluateTrajectory(obsMin: f64, obsMax: f64, obsFinal: f64, op: ClaimOp, target: f64, targetMax: f64): bool {
  let pass: bool = true;
  match (op) {
    OpLe => { pass = obsMax <= target; },
    OpLt => { pass = obsMax < target; },
    OpGe => { pass = obsMin >= target; },
    OpGt => { pass = obsMin > target; },
    OpEq => {
      let scale: f64 = fmax(1.0, fabs(target));
      pass = fabs(obsFinal - target) <= 1e-6 * scale;
    },
    OpNe => { pass = obsMax < target || obsMin > target; },
    OpIn => { pass = obsMin >= target && obsMax <= targetMax; },
  }
  return pass;
}

@no_gc
export fn computeStableClaimHash(srcPtr: usize, srcLen: i32, quotePtr: usize, quoteLen: i32): i64 {
  let h1: u32 = 2166136261 as u32;
  let h2: u32 = 16777619 as u32;
  for (let i: i32 = 0; i < srcLen; i += 1) {
    let ch: u32 = load<u8>(srcPtr + (i as usize)) as u32;
    if (ch >= 65 && ch <= 90) ch = ch + 32;
    h1 = (h1 ^ ch) * (16777619 as u32);
    h2 = (h2 ^ (ch + (i as u32))) * (2246822507 as u32);
  }
  for (let i: i32 = 0; i < quoteLen; i += 1) {
    let ch: u32 = load<u8>(quotePtr + (i as usize)) as u32;
    if (ch >= 65 && ch <= 90) ch = ch + 32;
    h1 = (h1 ^ ch) * (16777619 as u32);
    h2 = (h2 ^ (ch + (i as u32))) * (2246822507 as u32);
  }
  return (((h1 as u64) << 32) | (h2 as u64)) as i64;
}

export struct ClaimStore {
  interner: ptr<StringInterner>;
  okFlags: ptr<u8>;
  count: i32;
  cap: i32;
  stableHashes: ptr<i64>;
  sourceUriIds: ptr<i32>;
  sourceShaIds: ptr<i32>;
  targetSymIds: ptr<i32>;
  kinds: ptr<i32>;
  ops: ptr<i32>;
  units: ptr<i32>;
  targetVals: ptr<f64>;
  targetMaxs: ptr<f64>;
  statuses: ptr<i32>;
  confidences: ptr<f64>;

  fn create(initCap: i32): ptr<ClaimStore> {
    let c: i32 = initCap > 16 ? initCap : 64;
    let cs: ptr<ClaimStore> = stdAlloc(sizeof(ClaimStore) as i32) as ptr<ClaimStore>;
    cs.interner = stringInternerNew(0, 128, 4096) as ptr<StringInterner>;
    cs.okFlags = stdAlloc(8) as ptr<u8>;
    cs.count = 0;
    cs.cap = c;
    cs.stableHashes = stdAlloc(c * 8) as ptr<i64>;
    cs.sourceUriIds = stdAlloc(c * 4) as ptr<i32>;
    cs.sourceShaIds = stdAlloc(c * 4) as ptr<i32>;
    cs.targetSymIds = stdAlloc(c * 4) as ptr<i32>;
    cs.kinds = stdAlloc(c * 4) as ptr<i32>;
    cs.ops = stdAlloc(c * 4) as ptr<i32>;
    cs.units = stdAlloc(c * 4) as ptr<i32>;
    cs.targetVals = stdAlloc(c * 8) as ptr<f64>;
    cs.targetMaxs = stdAlloc(c * 8) as ptr<f64>;
    cs.statuses = stdAlloc(c * 4) as ptr<i32>;
    cs.confidences = stdAlloc(c * 8) as ptr<f64>;
    return cs;
  }

  fn intern(self: ptr<ClaimStore>, p: usize, len: i32): i32 {
    return stringInternerIntern(self.interner as usize, p, len);
  }

  fn addClaim(
    self: ptr<ClaimStore>,
    srcUriId: i32,
    srcShaId: i32,
    quotePtr: usize,
    quoteLen: i32,
    targetSymId: i32,
    kind: ClaimKind,
    op: ClaimOp,
    unit: ClaimUnit,
    val: f64,
    valMax: f64,
    confidence: f64
  ): ClaimId {
    if (self.count >= self.cap) {
      let nc: i32 = self.cap * 2;
      let nh: ptr<i64> = stdAlloc(nc * 8) as ptr<i64>;
      let nsu: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nss: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nts: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let no: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nu: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nv: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nvm: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nst: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ncf: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.count; i += 1) {
        nh[i] = self.stableHashes[i];
        nsu[i] = self.sourceUriIds[i];
        nss[i] = self.sourceShaIds[i];
        nts[i] = self.targetSymIds[i];
        nk[i] = self.kinds[i];
        no[i] = self.ops[i];
        nu[i] = self.units[i];
        nv[i] = self.targetVals[i];
        nvm[i] = self.targetMaxs[i];
        nst[i] = self.statuses[i];
        ncf[i] = self.confidences[i];
      }
      self.stableHashes = nh;
      self.sourceUriIds = nsu;
      self.sourceShaIds = nss;
      self.targetSymIds = nts;
      self.kinds = nk;
      self.ops = no;
      self.units = nu;
      self.targetVals = nv;
      self.targetMaxs = nvm;
      self.statuses = nst;
      self.confidences = ncf;
      self.cap = nc;
    }
    let up: usize = srcUriId >= 0 ? stringInternerPtr(self.interner as usize, srcUriId) : 0;
    let ul: i32 = srcUriId >= 0 ? stringInternerLen(self.interner as usize, srcUriId) : 0;
    let hash: i64 = computeStableClaimHash(up, ul, quotePtr, quoteLen);

    let idx: i32 = self.count;
    self.count = idx + 1;
    self.stableHashes[idx] = hash;
    self.sourceUriIds[idx] = srcUriId;
    self.sourceShaIds[idx] = srcShaId;
    self.targetSymIds[idx] = targetSymId;
    self.kinds[idx] = kind as i32;
    self.ops[idx] = op as i32;
    self.units[idx] = unit as i32;
    self.targetVals[idx] = val;
    self.targetMaxs[idx] = valMax;
    self.statuses[idx] = ClaimStatus.Ungrounded as i32;
    self.confidences[idx] = confidence;
    return idx as ClaimId;
  }

  fn verifyScalar(self: ptr<ClaimStore>, cid: ClaimId, observed: f64, obsUnit: ClaimUnit): ClaimStatus {
    let idx: i32 = cid as i32;
    if (idx < 0 || idx >= self.count) return ClaimStatus.Ungrounded;
    if (self.statuses[idx] == (ClaimStatus.Waived as i32)) return ClaimStatus.Waived;
    let tgtUnit: ClaimUnit = self.units[idx] as ClaimUnit;
    let convObs: f64 = claimConvertUnitValue(observed, obsUnit, tgtUnit, self.okFlags);
    if (self.okFlags[0] == (0 as u8)) {
      self.statuses[idx] = ClaimStatus.Conflict as i32;
      return ClaimStatus.Conflict;
    }
    let pass: bool = claimEvaluateScalar(convObs, self.ops[idx] as ClaimOp, self.targetVals[idx], self.targetMaxs[idx]);
    let st: ClaimStatus = pass ? ClaimStatus.Pass : ClaimStatus.Conflict;
    self.statuses[idx] = st as i32;
    return st;
  }

  fn markStaleForSource(self: ptr<ClaimStore>, srcUriId: i32, currentShaId: i32): i32 {
    let marked: i32 = 0;
    for (let i: i32 = 0; i < self.count; i += 1) {
      if (self.sourceUriIds[i] == srcUriId && self.sourceShaIds[i] != currentShaId &&
          self.statuses[i] != (ClaimStatus.Stale as i32)) {
        self.statuses[i] = ClaimStatus.Stale as i32;
        marked += 1;
      }
    }
    return marked;
  }

  // Synthesize a single feasible repair value in `displayUnit` satisfying all non-waived claims for `targetSymId`.
  fn suggestRepair(self: ptr<ClaimStore>, targetSymId: i32, displayUnit: ClaimUnit, outVal: ptr<f64>): bool {
    let lower: f64 = -1e300;
    let upper: f64 = 1e300;
    let lowerStrict: bool = false;
    let upperStrict: bool = false;
    let targetDim: i32 = claimUnitSiDim(displayUnit);
    let matched: i32 = 0;

    for (let i: i32 = 0; i < self.count; i += 1) {
      if (self.targetSymIds[i] != targetSymId) continue;
      if (self.statuses[i] == (ClaimStatus.Waived as i32)) continue;
      let u: ClaimUnit = self.units[i] as ClaimUnit;
      let uDim: i32 = claimUnitSiDim(u);
      if (targetDim != 0 && uDim != 0 && targetDim != uDim) return false;
      if (targetDim == 0 && uDim != 0) targetDim = uDim;
      let v: f64 = claimNormalizeUnitValue(self.targetVals[i], u);
      let op: ClaimOp = self.ops[i] as ClaimOp;
      matched += 1;
      match (op) {
        OpLe => { if (v < upper) { upper = v; upperStrict = false; } },
        OpLt => { if (v <= upper) { upper = v; upperStrict = true; } },
        OpGe => { if (v > lower) { lower = v; lowerStrict = false; } },
        OpGt => { if (v >= lower) { lower = v; lowerStrict = true; } },
        OpEq => {
          if (v > lower) { lower = v; lowerStrict = false; }
          if (v < upper) { upper = v; upperStrict = false; }
        },
        OpIn => {
          if (v > lower) { lower = v; lowerStrict = false; }
          let vm: f64 = claimNormalizeUnitValue(self.targetMaxs[i], u);
          if (vm < upper) { upper = vm; upperStrict = false; }
        },
        _ => {},
      }
    }
    if (matched == 0) return false;
    if (lower > upper || (lower == upper && (lowerStrict || upperStrict))) return false;

    let proposedSi: f64 = 0.0;
    let hasLo: bool = lower > -1e299;
    let hasHi: bool = upper < 1e299;
    if (hasLo && hasHi) {
      proposedSi = 0.5 * (lower + upper);
    } else if (hasHi) {
      proposedSi = upper > 0.0 ? upper * 0.9 : upper - fmax(1.0, fabs(upper) * 0.1);
    } else if (hasLo) {
      proposedSi = lower >= 0.0 ? (lower == 0.0 ? 1.0 : lower * 1.1) : lower * 0.9;
    } else {
      return false;
    }

    if (displayUnit != ClaimUnit.UnitNone && targetDim != 0) {
      let okConv: u8 = 0 as u8;
      let zeroSi: f64 = claimNormalizeUnitValue(0.0, displayUnit);
      let oneSi: f64 = claimNormalizeUnitValue(1.0, displayUnit);
      let sc: f64 = oneSi - zeroSi;
      if (sc == 0.0) return false;
      let _unused: u8 = okConv;
      outVal[0] = (proposedSi - zeroSi) / sc;
    } else {
      outVal[0] = proposedSi;
    }
    return true;
  }

  fn toJsonLd(self: ptr<ClaimStore>, buf: ptr<StdBuf>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let start: i32 = stdBufLen(bPtr);
    stdBufStr(bPtr, "{\"@type\":\"ms:ClaimGraph\",\"claims\":[" as ptr<u8>);
    for (let i: i32 = 0; i < self.count; i += 1) {
      if (i > 0) stdBufByte(bPtr, 44);
      stdBufStr(bPtr, "{\"id\":" as ptr<u8>);
      stdBufI32(bPtr, i);
      stdBufStr(bPtr, ",\"targetSym\":" as ptr<u8>);
      stdBufI32(bPtr, self.targetSymIds[i]);
      stdBufStr(bPtr, ",\"value\":" as ptr<u8>);
      emitF64Simple(bPtr, self.targetVals[i]);
      stdBufStr(bPtr, ",\"status\":" as ptr<u8>);
      stdBufI32(bPtr, self.statuses[i]);
      stdBufByte(bPtr, 125);
    }
    stdBufStr(bPtr, "]}" as ptr<u8>);
    return stdBufLen(bPtr) - start;
  }
}

// ============================================================================
// 6. ReqIF Requirement Nodes
// ============================================================================

export enum ReqStatus {
  Draft = 0,
  Approved = 1,
  Verified = 2,
  Violated = 3,
}

export enum AsilLevel {
  QM = 0,
  AsilA = 1,
  AsilB = 2,
  AsilC = 3,
  AsilD = 4,
}

export enum ReqRelKind {
  Satisfies = 0,
  Verifies = 1,
  Allocates = 2,
  Refines = 3,
}

export struct ReqIfSpec {
  interner: ptr<StringInterner>;
  specIdTerm: i32;
  titleTerm: i32;

  reqCount: i32;
  reqCap: i32;
  reqIdTerms: ptr<i32>;
  reqNameTerms: ptr<i32>;
  reqTextTerms: ptr<i32>;
  reqParentIdx: ptr<i32>;
  reqStatuses: ptr<i32>;
  reqAsils: ptr<i32>;
  reqHasLimit: ptr<u8>;
  reqLimits: ptr<f64>;
  reqOps: ptr<i32>;

  relCount: i32;
  relCap: i32;
  relSrcs: ptr<i32>;
  relTgts: ptr<i32>;
  relKinds: ptr<i32>;

  fn create(specIdPtr: usize, specIdLen: i32, titlePtr: usize, titleLen: i32): ptr<ReqIfSpec> {
    let r: ptr<ReqIfSpec> = stdAlloc(sizeof(ReqIfSpec) as i32) as ptr<ReqIfSpec>;
    r.interner = stringInternerNew(0, 128, 4096) as ptr<StringInterner>;
    r.specIdTerm = stringInternerIntern(r.interner as usize, specIdPtr, specIdLen);
    r.titleTerm = stringInternerIntern(r.interner as usize, titlePtr, titleLen);
    r.reqCap = 64;
    r.reqCount = 0;
    r.reqIdTerms = stdAlloc(r.reqCap * 4) as ptr<i32>;
    r.reqNameTerms = stdAlloc(r.reqCap * 4) as ptr<i32>;
    r.reqTextTerms = stdAlloc(r.reqCap * 4) as ptr<i32>;
    r.reqParentIdx = stdAlloc(r.reqCap * 4) as ptr<i32>;
    r.reqStatuses = stdAlloc(r.reqCap * 4) as ptr<i32>;
    r.reqAsils = stdAlloc(r.reqCap * 4) as ptr<i32>;
    r.reqHasLimit = stdAlloc(r.reqCap) as ptr<u8>;
    r.reqLimits = stdAlloc(r.reqCap * 8) as ptr<f64>;
    r.reqOps = stdAlloc(r.reqCap * 4) as ptr<i32>;

    r.relCap = 128;
    r.relCount = 0;
    r.relSrcs = stdAlloc(r.relCap * 4) as ptr<i32>;
    r.relTgts = stdAlloc(r.relCap * 4) as ptr<i32>;
    r.relKinds = stdAlloc(r.relCap * 4) as ptr<i32>;
    return r;
  }

  fn addRequirement(
    self: ptr<ReqIfSpec>,
    idPtr: usize,
    idLen: i32,
    namePtr: usize,
    nameLen: i32,
    textPtr: usize,
    textLen: i32,
    parentIdx: i32,
    asil: AsilLevel,
    hasLimit: bool,
    limitVal: f64,
    op: ClaimOp
  ): ReqId {
    if (self.reqCount >= self.reqCap) {
      let nc: i32 = self.reqCap * 2;
      let ni: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let np: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let na: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nh: ptr<u8> = stdAlloc(nc) as ptr<u8>;
      let nl: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let no: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.reqCount; i += 1) {
        ni[i] = self.reqIdTerms[i];
        nn[i] = self.reqNameTerms[i];
        nt[i] = self.reqTextTerms[i];
        np[i] = self.reqParentIdx[i];
        ns[i] = self.reqStatuses[i];
        na[i] = self.reqAsils[i];
        nh[i] = self.reqHasLimit[i];
        nl[i] = self.reqLimits[i];
        no[i] = self.reqOps[i];
      }
      self.reqIdTerms = ni;
      self.reqNameTerms = nn;
      self.reqTextTerms = nt;
      self.reqParentIdx = np;
      self.reqStatuses = ns;
      self.reqAsils = na;
      self.reqHasLimit = nh;
      self.reqLimits = nl;
      self.reqOps = no;
      self.reqCap = nc;
    }
    let idx: i32 = self.reqCount;
    self.reqCount = idx + 1;
    self.reqIdTerms[idx] = stringInternerIntern(self.interner as usize, idPtr, idLen);
    self.reqNameTerms[idx] = stringInternerIntern(self.interner as usize, namePtr, nameLen);
    self.reqTextTerms[idx] = stringInternerIntern(self.interner as usize, textPtr, textLen);
    self.reqParentIdx[idx] = parentIdx;
    self.reqStatuses[idx] = ReqStatus.Approved as i32;
    self.reqAsils[idx] = asil as i32;
    self.reqHasLimit[idx] = (hasLimit ? 1 : 0) as u8;
    self.reqLimits[idx] = limitVal;
    self.reqOps[idx] = op as i32;
    return idx as ReqId;
  }

  fn addRelation(self: ptr<ReqIfSpec>, srcIdx: i32, tgtIdx: i32, kind: ReqRelKind): void {
    if (self.relCount >= self.relCap) return;
    self.relSrcs[self.relCount] = srcIdx;
    self.relTgts[self.relCount] = tgtIdx;
    self.relKinds[self.relCount] = kind as i32;
    self.relCount += 1;
  }

  fn emitTerm(self: ptr<ReqIfSpec>, bPtr: usize, termId: i32): void {
    if (termId < 0) return;
    let p: usize = stringInternerPtr(self.interner as usize, termId);
    let l: i32 = stringInternerLen(self.interner as usize, termId);
    if (p != 0 && l > 0) stdBufSlice(bPtr, p, l);
  }

  fn emitXml(self: ptr<ReqIfSpec>, buf: ptr<StdBuf>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let start: i32 = stdBufLen(bPtr);
    stdBufStr(bPtr, "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<REQ-IF><THE-HEADER><REQ-IF-HEADER><TITLE>" as ptr<u8>);
    self.emitTerm(bPtr, self.titleTerm);
    stdBufStr(bPtr, "</TITLE></REQ-IF-HEADER></THE-HEADER><CORE-CONTENT><REQ-IF-CONTENT><SPEC-OBJECTS>\n" as ptr<u8>);
    for (let i: i32 = 0; i < self.reqCount; i += 1) {
      stdBufStr(bPtr, "  <SPEC-OBJECT IDENTIFIER=\"" as ptr<u8>);
      self.emitTerm(bPtr, self.reqIdTerms[i]);
      stdBufStr(bPtr, "\" LONG-NAME=\"" as ptr<u8>);
      self.emitTerm(bPtr, self.reqNameTerms[i]);
      stdBufStr(bPtr, "\"><VALUES><ATTRIBUTE-VALUE-STRING><THE-VALUE>" as ptr<u8>);
      self.emitTerm(bPtr, self.reqTextTerms[i]);
      stdBufStr(bPtr, "</THE-VALUE></ATTRIBUTE-VALUE-STRING></VALUES></SPEC-OBJECT>\n" as ptr<u8>);
    }
    stdBufStr(bPtr, "</SPEC-OBJECTS></REQ-IF-CONTENT></CORE-CONTENT></REQ-IF>\n" as ptr<u8>);
    return stdBufLen(bPtr) - start;
  }

  fn toModelicaVerifier(self: ptr<ReqIfSpec>, buf: ptr<StdBuf>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let start: i32 = stdBufLen(bPtr);
    stdBufStr(bPtr, "model RequirementsVerifier\n" as ptr<u8>);
    for (let i: i32 = 0; i < self.reqCount; i += 1) {
      if (self.reqHasLimit[i] == (0 as u8)) continue;
      stdBufStr(bPtr, "  parameter Real limit_" as ptr<u8>);
      self.emitTerm(bPtr, self.reqIdTerms[i]);
      stdBufStr(bPtr, " = " as ptr<u8>);
      emitF64Simple(bPtr, self.reqLimits[i]);
      stdBufStr(bPtr, ";\n" as ptr<u8>);
    }
    stdBufStr(bPtr, "equation\n" as ptr<u8>);
    for (let i: i32 = 0; i < self.reqCount; i += 1) {
      if (self.reqHasLimit[i] == (0 as u8)) continue;
      stdBufStr(bPtr, "  assert(val_" as ptr<u8>);
      self.emitTerm(bPtr, self.reqIdTerms[i]);
      let op: ClaimOp = self.reqOps[i] as ClaimOp;
      match (op) {
        OpLe => { stdBufStr(bPtr, " <= " as ptr<u8>); },
        OpLt => { stdBufStr(bPtr, " < " as ptr<u8>); },
        OpGe => { stdBufStr(bPtr, " >= " as ptr<u8>); },
        OpGt => { stdBufStr(bPtr, " > " as ptr<u8>); },
        OpEq => { stdBufStr(bPtr, " == " as ptr<u8>); },
        _ => { stdBufStr(bPtr, " <= " as ptr<u8>); },
      }
      stdBufStr(bPtr, "limit_" as ptr<u8>);
      self.emitTerm(bPtr, self.reqIdTerms[i]);
      stdBufStr(bPtr, ", \"Req violated\");\n" as ptr<u8>);
    }
    stdBufStr(bPtr, "end RequirementsVerifier;\n" as ptr<u8>);
    return stdBufLen(bPtr) - start;
  }
}

// ============================================================================
// 7. N-Ary Digital Thread Hypergraph
// ============================================================================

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

export const MAX_THREAD_DOMAINS: i32 = 18;
export const THREAD_HEADER_WORDS: i32 = 6;
export const THREAD_STRIDE: i32 = 24;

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

export struct ThreadBlastResult {
  impactedThreadCount: i32;
  impactedSlotCount: i32;
  staleCount: i32;
  conflictCount: i32;
  impactedThreads: ptr<i32>;
  impactedSlots: ptr<i32>;

  fn create(cap: i32): ptr<ThreadBlastResult> {
    let c: i32 = cap > 16 ? cap : 64;
    let r: ptr<ThreadBlastResult> = stdAlloc(sizeof(ThreadBlastResult) as i32) as ptr<ThreadBlastResult>;
    r.impactedThreadCount = 0;
    r.impactedSlotCount = 0;
    r.staleCount = 0;
    r.conflictCount = 0;
    r.impactedThreads = stdAlloc(c * 4) as ptr<i32>;
    r.impactedSlots = stdAlloc(c * 4) as ptr<i32>;
    return r;
  }
}

export struct DigitalThreadHypergraph {
  scratch: ptr<ScratchPool>;
  data: ptr<i32>;
  count: i32;
  cap: i32;

  fn create(initCap: i32): ptr<DigitalThreadHypergraph> {
    let c: i32 = initCap > 16 ? initCap : 128;
    let hg: ptr<DigitalThreadHypergraph> = stdAlloc(sizeof(DigitalThreadHypergraph) as i32) as ptr<DigitalThreadHypergraph>;
    hg.scratch = scratchPoolNew(8192);
    hg.count = 0;
    hg.cap = c;
    hg.data = stdAlloc(c * THREAD_STRIDE * 4) as ptr<i32>;
    return hg;
  }

  fn ensureCap(self: ptr<DigitalThreadHypergraph>, needed: i32): void {
    if (needed <= self.cap) return;
    let nc: i32 = self.cap * 2;
    if (nc < needed) nc = needed;
    let nd: ptr<i32> = stdAlloc(nc * THREAD_STRIDE * 4) as ptr<i32>;
    let words: i32 = self.count * THREAD_STRIDE;
    for (let i: i32 = 0; i < words; i += 1) nd[i] = self.data[i];
    self.data = nd;
    self.cap = nc;
  }

  fn findSlotByThreadId(self: ptr<DigitalThreadHypergraph>, threadId: ThreadId): i32 {
    let tid: i32 = threadId as i32;
    for (let s: i32 = 0; s < self.count; s += 1) {
      if (self.data[s * THREAD_STRIDE + THREAD_FIELD_ID] == tid) return s;
    }
    return -1;
  }

  fn createThread(
    self: ptr<DigitalThreadHypergraph>,
    threadId: ThreadId,
    revision: i32,
    relation: ThreadRelation,
    branchId: i32
  ): ThreadSlot {
    let ex: i32 = self.findSlotByThreadId(threadId);
    if (ex >= 0) return ex as ThreadSlot;
    self.ensureCap(self.count + 1);
    let slot: i32 = self.count;
    self.count = slot + 1;
    let off: i32 = slot * THREAD_STRIDE;
    self.data[off + THREAD_FIELD_ID] = threadId as i32;
    self.data[off + THREAD_FIELD_MASK] = 0;
    self.data[off + THREAD_FIELD_STATUS] = THREAD_STATUS_SYNCED;
    self.data[off + THREAD_FIELD_REVISION] = revision;
    self.data[off + THREAD_FIELD_RELATION] = relation as i32;
    self.data[off + THREAD_FIELD_BRANCH] = branchId;
    for (let d: i32 = 0; d < MAX_THREAD_DOMAINS; d += 1) {
      self.data[off + THREAD_HEADER_WORDS + d] = 0;
    }
    return slot as ThreadSlot;
  }

  fn bindDomainNode(self: ptr<DigitalThreadHypergraph>, slot: ThreadSlot, dom: ThreadDomain, nodeId: i32): void {
    let s: i32 = slot as i32;
    let d: i32 = dom as i32;
    if (s < 0 || s >= self.count || d < 0 || d >= MAX_THREAD_DOMAINS) return;
    let off: i32 = s * THREAD_STRIDE;
    self.data[off + THREAD_FIELD_MASK] = self.data[off + THREAD_FIELD_MASK] | (1 << d);
    self.data[off + THREAD_HEADER_WORDS + d] = nodeId;
  }

  fn getDomainNode(self: ptr<DigitalThreadHypergraph>, slot: ThreadSlot, dom: ThreadDomain): i32 {
    let s: i32 = slot as i32;
    let d: i32 = dom as i32;
    if (s < 0 || s >= self.count || d < 0 || d >= MAX_THREAD_DOMAINS) return 0;
    return self.data[s * THREAD_STRIDE + THREAD_HEADER_WORDS + d];
  }

  fn isRemoved(self: ptr<DigitalThreadHypergraph>, slot: ThreadSlot): bool {
    let s: i32 = slot as i32;
    if (s < 0 || s >= self.count) return false;
    return (self.data[s * THREAD_STRIDE + THREAD_FIELD_STATUS] & THREAD_STATUS_REMOVED) != 0;
  }

  fn isStale(self: ptr<DigitalThreadHypergraph>, slot: ThreadSlot): bool {
    let s: i32 = slot as i32;
    if (s < 0 || s >= self.count) return false;
    return (self.data[s * THREAD_STRIDE + THREAD_FIELD_STATUS] & THREAD_STATUS_STALE) != 0;
  }

  fn isConflicted(self: ptr<DigitalThreadHypergraph>, slot: ThreadSlot): bool {
    let s: i32 = slot as i32;
    if (s < 0 || s >= self.count) return false;
    return (self.data[s * THREAD_STRIDE + THREAD_FIELD_STATUS] & THREAD_STATUS_CONFLICT) != 0;
  }

  fn isSynced(self: ptr<DigitalThreadHypergraph>, slot: ThreadSlot): bool {
    let s: i32 = slot as i32;
    if (s < 0 || s >= self.count) return false;
    let st: i32 = self.data[s * THREAD_STRIDE + THREAD_FIELD_STATUS];
    return (st & THREAD_STATUS_SYNCED) != 0 &&
           (st & (THREAD_STATUS_STALE | THREAD_STATUS_CONFLICT | THREAD_STATUS_REMOVED)) == 0;
  }

  fn markStale(self: ptr<DigitalThreadHypergraph>, slot: ThreadSlot): void {
    let s: i32 = slot as i32;
    if (s < 0 || s >= self.count) return;
    let idx: i32 = s * THREAD_STRIDE + THREAD_FIELD_STATUS;
    self.data[idx] = self.data[idx] | THREAD_STATUS_STALE;
  }

  fn markConflict(self: ptr<DigitalThreadHypergraph>, slot: ThreadSlot): void {
    let s: i32 = slot as i32;
    if (s < 0 || s >= self.count) return;
    let idx: i32 = s * THREAD_STRIDE + THREAD_FIELD_STATUS;
    self.data[idx] = (self.data[idx] & ~THREAD_STATUS_SYNCED) | THREAD_STATUS_CONFLICT;
  }

  fn recordTheorySat(self: ptr<DigitalThreadHypergraph>, slot: ThreadSlot): void {
    let s: i32 = slot as i32;
    if (s < 0 || s >= self.count) return;
    let idx: i32 = s * THREAD_STRIDE + THREAD_FIELD_STATUS;
    self.data[idx] = (self.data[idx] & ~(THREAD_STATUS_CONFLICT | THREAD_STATUS_STALE)) | THREAD_STATUS_SYNCED;
  }

  fn markRemoved(self: ptr<DigitalThreadHypergraph>, slot: ThreadSlot): void {
    let s: i32 = slot as i32;
    if (s < 0 || s >= self.count) return;
    let idx: i32 = s * THREAD_STRIDE + THREAD_FIELD_STATUS;
    self.data[idx] = self.data[idx] | THREAD_STATUS_REMOVED;
  }

  fn forkBranch(self: ptr<DigitalThreadHypergraph>, parentBranchId: i32, newBranchId: i32): i32 {
    let cloned: i32 = 0;
    let curCount: i32 = self.count;
    let idOffset: i32 = 1000000;
    for (let s: i32 = 0; s < curCount; s += 1) {
      let off: i32 = s * THREAD_STRIDE;
      if ((self.data[off + THREAD_FIELD_STATUS] & THREAD_STATUS_REMOVED) != 0) continue;
      if (self.data[off + THREAD_FIELD_BRANCH] != parentBranchId) continue;
      let newTid: ThreadId = (self.data[off + THREAD_FIELD_ID] + idOffset * newBranchId) as ThreadId;
      let newSlot: ThreadSlot = self.createThread(
        newTid,
        self.data[off + THREAD_FIELD_REVISION],
        self.data[off + THREAD_FIELD_RELATION] as ThreadRelation,
        newBranchId
      );
      let mask: i32 = self.data[off + THREAD_FIELD_MASK];
      for (let d: i32 = 0; d < MAX_THREAD_DOMAINS; d += 1) {
        if ((mask & (1 << d)) != 0) {
          self.bindDomainNode(newSlot, d as ThreadDomain, self.data[off + THREAD_HEADER_WORDS + d]);
        }
      }
      cloned += 1;
    }
    return cloned;
  }

  fn computeBlastRadius(self: ptr<DigitalThreadHypergraph>, startDom: ThreadDomain, startNodeId: i32): ptr<ThreadBlastResult> {
    let res: ptr<ThreadBlastResult> = ThreadBlastResult.create(self.count + 16);
    let sc: ScratchScope = scratchScope(self.scratch);
    with (sc) {
      let visSlot: ptr<u8> = sc.allocU8(self.count + 1);
      let queue: ptr<i32> = sc.allocI32(self.count + 1);
      let qHead: i32 = 0;
      let qTail: i32 = 0;
      for (let s: i32 = 0; s < self.count; s += 1) visSlot[s] = 0 as u8;

      let sd: i32 = startDom as i32;
      for (let s: i32 = 0; s < self.count; s += 1) {
        if (self.isRemoved(s as ThreadSlot)) continue;
        let off: i32 = s * THREAD_STRIDE;
        if ((self.data[off + THREAD_FIELD_MASK] & (1 << sd)) != 0 &&
            self.data[off + THREAD_HEADER_WORDS + sd] == startNodeId) {
          visSlot[s] = 1 as u8;
          queue[qTail] = s;
          qTail += 1;
        }
      }

      while (qHead < qTail) {
        let curSlot: i32 = queue[qHead];
        qHead += 1;
        let off: i32 = curSlot * THREAD_STRIDE;
        res.impactedSlots[res.impactedSlotCount] = curSlot;
        res.impactedSlotCount += 1;
        res.impactedThreads[res.impactedThreadCount] = self.data[off + THREAD_FIELD_ID];
        res.impactedThreadCount += 1;
        if (self.isStale(curSlot as ThreadSlot)) res.staleCount += 1;
        if (self.isConflicted(curSlot as ThreadSlot)) res.conflictCount += 1;

        let mask: i32 = self.data[off + THREAD_FIELD_MASK];
        for (let d: i32 = 0; d < MAX_THREAD_DOMAINS; d += 1) {
          if ((mask & (1 << d)) == 0) continue;
          let nId: i32 = self.data[off + THREAD_HEADER_WORDS + d];
          for (let os: i32 = 0; os < self.count; os += 1) {
            if (visSlot[os] != (0 as u8) || self.isRemoved(os as ThreadSlot)) continue;
            let oOff: i32 = os * THREAD_STRIDE;
            if ((self.data[oOff + THREAD_FIELD_MASK] & (1 << d)) != 0 &&
                self.data[oOff + THREAD_HEADER_WORDS + d] == nId) {
              visSlot[os] = 1 as u8;
              queue[qTail] = os;
              qTail += 1;
            }
          }
        }
      }
    }
    return res;
  }

  fn markBlastRadiusStale(self: ptr<DigitalThreadHypergraph>, startDom: ThreadDomain, startNodeId: i32): i32 {
    let br: ptr<ThreadBlastResult> = self.computeBlastRadius(startDom, startNodeId);
    for (let i: i32 = 0; i < br.impactedSlotCount; i += 1) {
      self.markStale(br.impactedSlots[i] as ThreadSlot);
    }
    return br.impactedSlotCount;
  }
}

// ============================================================================
// 8. Multi-Disciplinary Trade Study (Weighted Scoring & Pareto Front)
// ============================================================================

export enum ObjectiveSense {
  Minimize = 0,
  Maximize = 1,
}

export struct TradeStudyResult {
  totalCandidates: i32;
  paretoCount: i32;
  kneeCandidateIdx: i32;
  bestWeightedIdx: i32;
  hypervolumeEstimate: f64;
  ranks: ptr<i32>;
  crowdingDist: ptr<f64>;
  utopiaDist: ptr<f64>;
  weightedScores: ptr<f64>;
}

export struct TradeStudy {
  scratch: ptr<ScratchPool>;
  maxObjectives: i32;
  objCount: i32;
  objSense: ptr<i32>;
  objWeight: ptr<f64>;

  candCount: i32;
  candCap: i32;
  candIds: ptr<i32>;
  objMatrix: ptr<f64>; // flat cand * maxObjectives + obj
  branchIds: ptr<i32>;

  fn create(maxObjectives: i32, initCands: i32): ptr<TradeStudy> {
    let mo: i32 = maxObjectives > 1 ? maxObjectives : 8;
    let cc: i32 = initCands > 8 ? initCands : 64;
    let ts: ptr<TradeStudy> = stdAlloc(sizeof(TradeStudy) as i32) as ptr<TradeStudy>;
    ts.scratch = scratchPoolNew(8192);
    ts.maxObjectives = mo;
    ts.objCount = 0;
    ts.objSense = stdAlloc(mo * 4) as ptr<i32>;
    ts.objWeight = stdAlloc(mo * 8) as ptr<f64>;
    ts.candCount = 0;
    ts.candCap = cc;
    ts.candIds = stdAlloc(cc * 4) as ptr<i32>;
    ts.objMatrix = stdAlloc(cc * mo * 8) as ptr<f64>;
    ts.branchIds = stdAlloc(cc * 4) as ptr<i32>;
    return ts;
  }

  fn addObjective(self: ptr<TradeStudy>, sense: ObjectiveSense, weight: f64): i32 {
    if (self.objCount >= self.maxObjectives) return -1;
    let idx: i32 = self.objCount;
    self.objCount = idx + 1;
    self.objSense[idx] = sense as i32;
    self.objWeight[idx] = weight;
    return idx;
  }

  fn addCandidate(self: ptr<TradeStudy>, candId: i32): i32 {
    if (self.candCount >= self.candCap) {
      let nc: i32 = self.candCap * 2;
      let nIds: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nBr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nMat: ptr<f64> = stdAlloc(nc * self.maxObjectives * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.candCount; i += 1) {
        nIds[i] = self.candIds[i];
        nBr[i] = self.branchIds[i];
      }
      let totalCells: i32 = self.candCount * self.maxObjectives;
      for (let i: i32 = 0; i < totalCells; i += 1) nMat[i] = self.objMatrix[i];
      self.candIds = nIds;
      self.branchIds = nBr;
      self.objMatrix = nMat;
      self.candCap = nc;
    }
    let idx: i32 = self.candCount;
    self.candCount = idx + 1;
    self.candIds[idx] = candId;
    self.branchIds[idx] = 0;
    let off: i32 = idx * self.maxObjectives;
    for (let j: i32 = 0; j < self.maxObjectives; j += 1) self.objMatrix[off + j] = 0.0;
    return idx;
  }

  fn setObjective(self: ptr<TradeStudy>, candIdx: i32, objIdx: i32, val: f64): void {
    if (candIdx < 0 || candIdx >= self.candCount || objIdx < 0 || objIdx >= self.objCount) return;
    self.objMatrix[candIdx * self.maxObjectives + objIdx] = val;
  }

  fn dominates(self: ptr<TradeStudy>, a: i32, b: i32): bool {
    let better: bool = false;
    let aOff: i32 = a * self.maxObjectives;
    let bOff: i32 = b * self.maxObjectives;
    for (let j: i32 = 0; j < self.objCount; j += 1) {
      let va: f64 = self.objMatrix[aOff + j];
      let vb: f64 = self.objMatrix[bOff + j];
      let sense: ObjectiveSense = self.objSense[j] as ObjectiveSense;
      match (sense) {
        Minimize => {
          if (va > vb) return false;
          if (va < vb) better = true;
        },
        Maximize => {
          if (va < vb) return false;
          if (va > vb) better = true;
        },
      }
    }
    return better;
  }

  fn evaluate(self: ptr<TradeStudy>): ptr<TradeStudyResult> {
    let N: i32 = self.candCount;
    let res: ptr<TradeStudyResult> = stdAlloc(sizeof(TradeStudyResult) as i32) as ptr<TradeStudyResult>;
    res.totalCandidates = N;
    res.paretoCount = 0;
    res.kneeCandidateIdx = 0;
    res.bestWeightedIdx = 0;
    res.hypervolumeEstimate = 0.0;
    let sz: i32 = N > 1 ? N : 1;
    res.ranks = stdAlloc(sz * 4) as ptr<i32>;
    res.crowdingDist = stdAlloc(sz * 8) as ptr<f64>;
    res.utopiaDist = stdAlloc(sz * 8) as ptr<f64>;
    res.weightedScores = stdAlloc(sz * 8) as ptr<f64>;
    if (N <= 0 || self.objCount <= 0) return res;

    let sc: ScratchScope = scratchScope(self.scratch);
    with (sc) {
      let domCount: ptr<i32> = sc.allocI32(N);
      let domMat: ptr<u8> = sc.allocU8(N * N);
      for (let i: i32 = 0; i < N; i += 1) {
        domCount[i] = 0;
        res.ranks[i] = -1;
        res.crowdingDist[i] = 0.0;
        res.utopiaDist[i] = 0.0;
        res.weightedScores[i] = 0.0;
      }
      for (let i: i32 = 0; i < N * N; i += 1) domMat[i] = 0 as u8;

      for (let p: i32 = 0; p < N; p += 1) {
        for (let q: i32 = p + 1; q < N; q += 1) {
          if (self.dominates(p, q)) {
            domMat[p * N + q] = 1 as u8;
            domCount[q] = domCount[q] + 1;
          } else if (self.dominates(q, p)) {
            domMat[q * N + p] = 1 as u8;
            domCount[p] = domCount[p] + 1;
          }
        }
      }

      // Non-dominated sorting fronts
      let front: ptr<i32> = sc.allocI32(N);
      let nextFront: ptr<i32> = sc.allocI32(N);
      let fLen: i32 = 0;
      for (let p: i32 = 0; p < N; p += 1) {
        if (domCount[p] == 0) {
          res.ranks[p] = 0;
          front[fLen] = p;
          fLen += 1;
        }
      }
      res.paretoCount = fLen;

      let curRank: i32 = 0;
      while (fLen > 0) {
        let nfLen: i32 = 0;
        for (let i: i32 = 0; i < fLen; i += 1) {
          let p: i32 = front[i];
          for (let q: i32 = 0; q < N; q += 1) {
            if (domMat[p * N + q] != (0 as u8)) {
              domCount[q] = domCount[q] - 1;
              if (domCount[q] == 0) {
                res.ranks[q] = curRank + 1;
                nextFront[nfLen] = q;
                nfLen += 1;
              }
            }
          }
        }
        curRank += 1;
        for (let i: i32 = 0; i < nfLen; i += 1) front[i] = nextFront[i];
        fLen = nfLen;
      }

      // Objective bounds for normalization
      let minB: ptr<f64> = sc.allocF64(self.objCount);
      let maxB: ptr<f64> = sc.allocF64(self.objCount);
      for (let j: i32 = 0; j < self.objCount; j += 1) {
        let mn: f64 = 1e300;
        let mx: f64 = -1e300;
        for (let i: i32 = 0; i < N; i += 1) {
          let v: f64 = self.objMatrix[i * self.maxObjectives + j];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
        minB[j] = mn;
        maxB[j] = mx;
      }

      // Weighted score (higher = better) + Knee-point Utopia distance on Rank 0
      let bestUtopia: f64 = 1e300;
      let bestScore: f64 = -1e300;
      let pFront: ptr<i32> = sc.allocI32(N);
      let pLen: i32 = 0;

      for (let i: i32 = 0; i < N; i += 1) {
        let sumSq: f64 = 0.0;
        let wScore: f64 = 0.0;
        for (let j: i32 = 0; j < self.objCount; j += 1) {
          let span: f64 = maxB[j] - minB[j];
          if (span <= 1e-12) span = 1e-12;
          let v: f64 = self.objMatrix[i * self.maxObjectives + j];
          let sense: ObjectiveSense = self.objSense[j] as ObjectiveSense;
          let utopiaNorm: f64 = 0.0;
          let goodNorm: f64 = 0.0;
          match (sense) {
            Minimize => {
              utopiaNorm = (v - minB[j]) / span;
              goodNorm = (maxB[j] - v) / span;
            },
            Maximize => {
              utopiaNorm = (maxB[j] - v) / span;
              goodNorm = (v - minB[j]) / span;
            },
          }
          let w: f64 = self.objWeight[j];
          sumSq += w * utopiaNorm * utopiaNorm;
          wScore += w * goodNorm;
        }
        let dist: f64 = sqrtF64(sumSq);
        res.utopiaDist[i] = dist;
        res.weightedScores[i] = wScore;
        if (wScore > bestScore) {
          bestScore = wScore;
          res.bestWeightedIdx = i;
        }
        if (res.ranks[i] == 0) {
          pFront[pLen] = i;
          pLen += 1;
          if (dist < bestUtopia) {
            bestUtopia = dist;
            res.kneeCandidateIdx = i;
          }
        }
      }

      // Crowding distance on Rank 0 Pareto front
      if (pLen <= 2) {
        for (let i: i32 = 0; i < pLen; i += 1) res.crowdingDist[pFront[i]] = 1e14;
      } else {
        for (let j: i32 = 0; j < self.objCount; j += 1) {
          // Sort pFront by objective j
          for (let a: i32 = 1; a < pLen; a += 1) {
            let key: i32 = pFront[a];
            let kv: f64 = self.objMatrix[key * self.maxObjectives + j];
            let b: i32 = a - 1;
            while (b >= 0 && self.objMatrix[pFront[b] * self.maxObjectives + j] > kv) {
              pFront[b + 1] = pFront[b];
              b -= 1;
            }
            pFront[b + 1] = key;
          }
          res.crowdingDist[pFront[0]] = 1e14;
          res.crowdingDist[pFront[pLen - 1]] = 1e14;
          let span: f64 = maxB[j] - minB[j];
          if (span <= 1e-12) span = 1e-12;
          for (let k: i32 = 1; k < pLen - 1; k += 1) {
            let idx: i32 = pFront[k];
            if (res.crowdingDist[idx] < 1e14) {
              let diff: f64 = self.objMatrix[pFront[k + 1] * self.maxObjectives + j] -
                              self.objMatrix[pFront[k - 1] * self.maxObjectives + j];
              res.crowdingDist[idx] = res.crowdingDist[idx] + fabs(diff) / span;
            }
          }
        }
      }

      // 2D Hypervolume estimate for 2 objectives
      if (self.objCount == 2 && pLen >= 2) {
        let span0: f64 = maxB[0] - minB[0];
        let span1: f64 = maxB[1] - minB[1];
        if (span0 <= 1e-12) span0 = 1.0;
        if (span1 <= 1e-12) span1 = 1.0;
        let s0: ObjectiveSense = self.objSense[0] as ObjectiveSense;
        let s1: ObjectiveSense = self.objSense[1] as ObjectiveSense;
        let norm0 = sc.allocF64(pLen);
        let h1 = sc.allocF64(pLen);
        for (let i: i32 = 0; i < pLen; i += 1) {
          let ci: i32 = pFront[i];
          let v0: f64 = self.objMatrix[ci * self.maxObjectives];
          let v1: f64 = self.objMatrix[ci * self.maxObjectives + 1];
          norm0[i] = s0 == ObjectiveSense.Minimize ? (v0 - minB[0]) / span0 : (maxB[0] - v0) / span0;
          h1[i] = s1 == ObjectiveSense.Minimize ? (maxB[1] - v1) / span1 : (v1 - minB[1]) / span1;
        }
        // Sort by norm0 ascending
        for (let a: i32 = 1; a < pLen; a += 1) {
          let kn: f64 = norm0[a];
          let kh: f64 = h1[a];
          let b: i32 = a - 1;
          while (b >= 0 && norm0[b] > kn) {
            norm0[b + 1] = norm0[b];
            h1[b + 1] = h1[b];
            b -= 1;
          }
          norm0[b + 1] = kn;
          h1[b + 1] = kh;
        }
        let hv: f64 = 0.0;
        for (let i: i32 = 0; i < pLen - 1; i += 1) {
          hv += fabs(norm0[i + 1] - norm0[i]) * fabs(h1[i]);
        }
        res.hypervolumeEstimate = hv;
      }
    }
    return res;
  }

  fn federateToHypergraph(
    self: ptr<TradeStudy>,
    hg: ptr<DigitalThreadHypergraph>,
    parentBranchId: i32
  ): i32 {
    let res: ptr<TradeStudyResult> = self.evaluate();
    let forked: i32 = 0;
    let counter: i32 = 1;
    for (let i: i32 = 0; i < self.candCount; i += 1) {
      if (res.ranks[i] == 0) {
        let varBranch: i32 = parentBranchId * 100 + counter;
        counter += 1;
        hg.forkBranch(parentBranchId, varBranch);
        self.branchIds[i] = varBranch;
        forked += 1;
      }
    }
    return forked;
  }
}
