// SPDX-License-Identifier: AGPL-3.0-or-later
// Comprehensive tests for Polyglot Import Dispatch & 18-Domain Digital Thread Hypergraph.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { abs } from "@modelscript/std/core/math";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import {
  ConstraintSense,
  CorrespondenceCoordinator,
  CylinderFitResult,
  DigitalThreadHypergraph,
  HtmlReporter,
  LANG_MODELICA,
  LANG_PSCAD,
  LANG_PSSE,
  LANG_SYSML2,
  LANG_UNKNOWN,
  MAX_THREAD_DOMAINS,
  PhysicsSimplexReconciler,
  PolyglotGraph,
  PolyglotImportResult,
  PolyglotLangAdapter,
  PolyglotSourceMeta,
  ProjectionPlane,
  ProvAgentKind,
  ProvenanceGraph,
  ReconcileStatus,
  SemanticEnvelopeLevel,
  StackContributor,
  SurfacePoint3D,
  TggPatternEngine,
  ThreadDomain,
  ThreadLinkStatus,
  ThreadLockfile,
  ThreadLockfileDiff,
  ThreadRelation,
  ToleranceMethod,
  ToleranceStackResult,
  ToleranceViolation,
  WallThicknessFitResult,
  WhatIfAnalyzer,
  WhatIfFlip,
  WhatIfRequirementImpact,
  clearLangAdapter,
  gdtAnalyzeStack,
  langDetect,
  langDetectExt,
  langDetectShebang,
  langHasAdapter,
  langHasSiblingDyrPath,
  langIsDyrPath,
  langStemName,
  msImportPsseSources,
  msImportSource,
  polyglotResultNew,
  registerLangAdapter,
  shapeEmitWritebackPatch,
  shapeFitCylinderRadius,
  shapeFitWallThickness,
} from "@modelscript/std/interop/index";
import { AstNode, NodeKind } from "../src/ir/ast";
import {
  detectPolyglotImportLang,
  expandPolyglotImportFromSource,
  polyglotCacheCount,
  polyglotCacheReset,
} from "../src/module/polyglot-dispatch";

function ptCStrEq(aPtr: usize, aLen: i32, lit: u8*): bool {
  unsafe {
    let n: i32 = 0;
    while (lit[n] != 0u8) n += 1;
    if (aLen != n) return false;
    let a = aPtr as u8*;
    for (let i: i32 = 0; i < n; i += 1) {
      if (a[i] != lit[i]) return false;
    }
    return true;
  }
}

function ptBufContains(buf: ByteBuffer, needle: u8*): bool {
  unsafe {
    let nLen: i32 = 0;
    while (needle[nLen] != 0u8) nLen += 1;
    if (nLen == 0) return true;
    let hLen: i32 = buf.len as i32;
    if (nLen > hLen) return false;
    for (let i: i32 = 0; i <= hLen - nLen; i += 1) {
      let ok: bool = true;
      for (let j: i32 = 0; j < nLen; j += 1) {
        if (buf.data[i + j] != needle[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }
}

class MockModelicaAdapter implements PolyglotLangAdapter {
  calls: i32;
  constructor() {
    this.calls = 0;
  }
  importSource(
    srcPtr: usize,
    srcLen: i32,
    dyrPtr: usize,
    dyrLen: i32,
    targetPtr: usize,
    targetLen: i32
  ): usize {
    this.calls += 1;
    let rp: usize = polyglotResultNew(LANG_MODELICA);
    unsafe {
      let r = rp as PolyglotImportResult;
      r.daePtr = (srcLen as usize) + (targetLen as usize) + 100;
      r.errCount = 0;
    }
    return rp;
  }
}

export function test_polyglot_ext_and_shebang_dispatch(): i32 {
  arenaInit(16);
  unsafe {
    if (langDetectExt("motor.mo" as usize, 8) != LANG_MODELICA) return 1;
    if (langDetectExt("MOTOR.MO" as usize, 8) != LANG_MODELICA) return 2;
    if (langDetectExt("arch.sysml" as usize, 10) != LANG_SYSML2) return 3;
    if (langDetectExt("lib.kerml" as usize, 9) != LANG_SYSML2) return 4;
    if (langDetectExt("ieee9.raw" as usize, 9) != LANG_PSSE) return 5;
    if (langDetectExt("ieee9.DYR" as usize, 9) != LANG_PSSE) return 6;
    if (langDetectExt("hvdc.pscx" as usize, 9) != LANG_PSCAD) return 7;
    if (langDetectExt("notes.txt" as usize, 9) != LANG_UNKNOWN) return 8;

    let sbMo: u8* = "#!/usr/bin/env modelica\nmodel M end M;" as u8*;
    if (langDetectShebang(sbMo as usize, 38) != LANG_MODELICA) return 9;
    let sbSys: u8* = "#!/usr/bin/env -S sysml\npart def A;" as u8*;
    if (langDetectShebang(sbSys as usize, 35) != LANG_SYSML2) return 10;
    let sbPsse: u8* = "#!/opt/psse\n0, 100.0" as u8*;
    if (langDetectShebang(sbPsse as usize, 22) != LANG_PSSE) return 11;
    let sbPscad: u8* = "#!/usr/bin/env pscad\n<project/>" as u8*;
    if (langDetectShebang(sbPscad as usize, 31) != LANG_PSCAD) return 12;

    // Extension wins over shebang when both exist
    if (langDetect("override.pscx" as usize, 13, sbMo as usize, 38) != LANG_PSCAD) return 13;
    // Shebang fallback when extension is unknown
    if (detectPolyglotImportLang("script.dat" as usize, 10, sbSys as usize, 35) != LANG_SYSML2) return 14;

    if (!langIsDyrPath("grid.dyr" as usize, 8)) return 15;
    if (langIsDyrPath("grid.raw" as usize, 8)) return 16;

    let lenBox: usize = alloc(4);
    let sibPtr: usize = langHasSiblingDyrPath("sub/ieee9.raw" as usize, 13, lenBox);
    let sibLen: i32 = (lenBox as i32*)[0];
    if (sibPtr == 0 || !ptCStrEq(sibPtr, sibLen, "sub/ieee9.dyr" as u8*)) return 17;
    if (langHasSiblingDyrPath("sub/ieee9.mo" as usize, 12, lenBox) != 0) return 18;

    let s1: usize = langStemName("pkg/9bus-test.raw" as usize, 17, lenBox);
    if (!ptCStrEq(s1, (lenBox as i32*)[0], "M9bus_test" as u8*)) return 19;
    let s2: usize = langStemName("a/b/Pendulum.mo" as usize, 15, lenBox);
    if (!ptCStrEq(s2, (lenBox as i32*)[0], "Pendulum" as u8*)) return 20;
  }
  return 0;
}

export function test_lang_import_and_cache_dispatch(): i32 {
  arenaInit(16);
  polyglotCacheReset();
  unsafe {
    let moSrc: u8* = "model Pendulum Real x; end Pendulum;" as u8*;
    let resPtr: usize = msImportSource(LANG_MODELICA, moSrc as usize, 36, "Pendulum" as usize, 8);
    let r = resPtr as PolyglotImportResult;
    if (r.lang != LANG_MODELICA || r.errCount != 0 || r.auxPtr == 0) return 1;
    let srcMeta = r.auxPtr as PolyglotSourceMeta;
    if (srcMeta.srcLen != 36 || srcMeta.targetLen != 8) return 2;

    let pssePtr: usize = msImportPsseSources("rawdata" as usize, 7, "dyrdata" as usize, 7, "Grid" as usize, 4);
    let pr = pssePtr as PolyglotImportResult;
    if (pr.lang != LANG_PSSE || pr.errCount != 0) return 3;
    let pm = pr.auxPtr as PolyglotSourceMeta;
    if (pm.srcLen != 7 || pm.dyrLen != 7) return 4;

    let badPtr: usize = msImportSource(LANG_UNKNOWN, moSrc as usize, 36, 0, 0);
    if ((badPtr as PolyglotImportResult).errCount != 1) return 5;

    // Register a custom adapter and verify AST reification + content-addressed caching
    let mock = new MockModelicaAdapter();
    if (!registerLangAdapter(LANG_MODELICA, mock)) return 6;
    if (!langHasAdapter(LANG_MODELICA)) return 7;

    let e1: AstNode? = expandPolyglotImportFromSource(
      "models/Pendulum.mo" as usize, 18,
      moSrc as usize, 36,
      0, 0,
      "Pendulum" as usize, 8
    );
    if (e1 == null || e1.kind != NodeKind.Entity || e1.resolvedIdx != LANG_MODELICA) return 8;
    if (!ptCStrEq(e1.namePtr, e1.nameLen, "Pendulum" as u8*)) return 9;
    if (mock.calls != 1 || polyglotCacheCount() != 1) return 10;

    // Second import with identical path/content/target hits cache without invoking adapter again
    let e2: AstNode? = expandPolyglotImportFromSource(
      "models/Pendulum.mo" as usize, 18,
      moSrc as usize, 36,
      0, 0,
      "Pendulum" as usize, 8
    );
    if (e2 == null || mock.calls != 1 || polyglotCacheCount() != 1) return 11;

    // Changed content misses cache and invokes adapter again
    let moSrc2: u8* = "model Pendulum Real y; end Pendulum;" as u8*;
    let e3: AstNode? = expandPolyglotImportFromSource(
      "models/Pendulum.mo" as usize, 18,
      moSrc2 as usize, 36,
      0, 0,
      "Pendulum" as usize, 8
    );
    if (e3 == null || mock.calls != 2 || polyglotCacheCount() != 2) return 12;

    // Verify metadata child Prop exists on synthesized Entity
    let foundLangProp: bool = false;
    let ch: AstNode? = e1.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Prop && ptCStrEq(ch.namePtr, ch.nameLen, "polyglot_lang" as u8*)) {
        if (ch.intVal == LANG_MODELICA && ptCStrEq(ch.extPtr, ch.extLen, "modelica" as u8*)) {
          foundLangProp = true;
        }
      }
      ch = ch.next;
    }
    if (!foundLangProp) return 13;

    clearLangAdapter(LANG_MODELICA);
    if (langHasAdapter(LANG_MODELICA)) return 14;
  }
  return 0;
}

export function test_hypergraph_18_domains_and_overflow(): i32 {
  arenaInit(16);
  let hg: DigitalThreadHypergraph = DigitalThreadHypergraph.create(16);
  let slot: i32 = hg.createThread(101, 0, ThreadRelation.Aligned as i32);
  if (slot != 0) return 1;

  // Bind all 18 canonical domains (0..17) into one N-ary hyperedge
  for (let d: i32 = 0; d < MAX_THREAD_DOMAINS; d += 1) {
    if (!hg.bindDomainNode(slot, d, 1000 + d)) return 2;
  }
  if (hg.getDomainMask(slot) != 0x3ffff) return 3;
  if (hg.activeDomainCount(slot) != 18) return 4;
  for (let d: i32 = 0; d < MAX_THREAD_DOMAINS; d += 1) {
    if (hg.getDomainNode(slot, d) != 1000 + d) return 5;
  }

  unsafe {
    if (hg.getDomainId("sysml" as usize, 5) != (ThreadDomain.SysML2 as i32)) return 6;
    if (hg.getDomainId("step" as usize, 4) != (ThreadDomain.CAD as i32)) return 7;
    if (hg.getDomainId("reqif" as usize, 5) != (ThreadDomain.Requirements as i32)) return 8;
    if (hg.getDomainId("fmi3" as usize, 4) != (ThreadDomain.FMU as i32)) return 9;
    if (hg.getDomainId("psse" as usize, 4) != (ThreadDomain.PowerRMS as i32)) return 10;
    if (hg.getDomainId("pscad" as usize, 5) != (ThreadDomain.PowerEMT as i32)) return 11;

    // Register dynamic overflow domains >= 18
    let dSpic: i32 = hg.resolveOrRegisterDomain("spice" as usize, 5);
    let dVhd: i32 = hg.resolveOrRegisterDomain("vhdl" as usize, 4);
    if (dSpic != 18 || dVhd != 19) return 12;
    if (hg.resolveOrRegisterDomain("SPICE" as usize, 5) != dSpic) return 13;
    if (!hg.bindDomainNode(slot, dSpic, 2018)) return 14;
    if (hg.getDomainNode(slot, dSpic) != 2018) return 15;
    if (hg.activeDomainCount(slot) != 19) return 16;

    let outLen: usize = alloc(4);
    let namePtr: usize = hg.getDomainName(dSpic, outLen);
    if (!ptCStrEq(namePtr, (outLen as i32*)[0], "spice" as u8*)) return 17;
  }

  let jBuf = new ByteBuffer(256);
  hg.toJson(jBuf);
  unsafe {
    if (!ptBufContains(jBuf, "\"powerrms\":1016" as u8*)) return 18;
    if (!ptBufContains(jBuf, "\"poweremt\":1017" as u8*)) return 19;
  }
  return 0;
}

export function test_hypergraph_staleness_and_conflicts(): i32 {
  arenaInit(16);
  let hg: DigitalThreadHypergraph = DigitalThreadHypergraph.create(16);
  let s0: i32 = hg.createThread(1, 0, ThreadRelation.Satisfies as i32);
  let s1: i32 = hg.createThread(2, 0, ThreadRelation.Verifies as i32);
  let s2: i32 = hg.createThread(3, 0, ThreadRelation.Aligned as i32); // disconnected

  // s0 connects SysML2(10) <-> Modelica(20) <-> CAD(30)
  hg.bindDomainNode(s0, ThreadDomain.SysML2 as i32, 10);
  hg.bindDomainNode(s0, ThreadDomain.Modelica as i32, 20);
  hg.bindDomainNode(s0, ThreadDomain.CAD as i32, 30);
  // s1 connects Modelica(20) <-> Requirements(40) <-> PowerRMS(50)
  hg.bindDomainNode(s1, ThreadDomain.Modelica as i32, 20);
  hg.bindDomainNode(s1, ThreadDomain.Requirements as i32, 40);
  hg.bindDomainNode(s1, ThreadDomain.PowerRMS as i32, 50);
  // s2 is isolated
  hg.bindDomainNode(s2, ThreadDomain.BOM as i32, 99);

  let affected: i32 = hg.propagateStaleFromNode(ThreadDomain.SysML2 as i32, 10);
  if (affected != 2) return 1;
  if (!hg.isStale(s0) || !hg.isStale(s1)) return 2;
  if (hg.isStale(s2) || !hg.isSynced(s2)) return 3;
  if (hg.staleCount() != 2) return 4;
  if (hg.getRevision(s0) != 2 || hg.getRevision(s1) != 2 || hg.getRevision(s2) != 1) return 5;

  unsafe {
    let reason: u8* = "Unit mismatch m vs mm" as u8*;
    hg.markConflict(s1, reason as usize, 21);
    if (!hg.isConflicted(s1) || hg.conflictCount() != 1) return 6;
    let lenBox: usize = alloc(4);
    let rPtr: usize = hg.getConflictReason(s1, lenBox);
    if (!ptCStrEq(rPtr, (lenBox as i32*)[0], reason)) return 7;
  }

  hg.clearConflictAndSync(s1);
  if (hg.isConflicted(s1) || !hg.isSynced(s1) || hg.conflictCount() != 0) return 8;

  hg.markRemoved(s2);
  if (!hg.isRemoved(s2)) return 9;
  unsafe {
    let slots = alloc(16) as i32*;
    let br: i32 = hg.blastRadius(ThreadDomain.BOM as i32, 99, slots, 4);
    if (br != 0) return 10;
  }
  return 0;
}

export function test_correspondence_and_tgg_envelope(): i32 {
  arenaInit(16);
  unsafe {
    let g: PolyglotGraph = PolyglotGraph.create();
    let tgg: TggPatternEngine = TggPatternEngine.create(g);
    tgg.addAffineRule(
      "m_to_mm" as usize, 7,
      "LenM" as usize, 4,
      "LenMM" as usize, 5,
      "v" as usize, 1,
      "v" as usize, 1,
      1000.0, 0.0, 10
    );
    if (tgg.leakedRuleCount() != 0) return 1;
    let src: i32 = g.addNode("shaft" as usize, 5, "LenM" as usize, 4, 0, 0);
    g.setNumProp(src, "v" as usize, 1, 2.5);
    let fwd: i32 = tgg.evaluateForward(src);
    let bwd: i32 = tgg.evaluateBackward(fwd);
    let keyV: i32 = g.intern("v" as usize, 1);
    if (abs(g.getNumProp(fwd, keyV).val - 2500.0) > 1.0e-9) return 2;
    if (abs(g.getNumProp(bwd, keyV).val - 2.5) > 1.0e-9) return 3;

    if (!tgg.verifyEnvelopeCompliance(
      SemanticEnvelopeLevel.L3,
      "LenM" as usize, 4,
      "v" as usize, 1,
      "v" as usize, 1,
      20, 1.0e-6
    )) return 4;

    // Leaked rule (scale = 0) fails envelope check
    tgg.addAffineRule("leak" as usize, 4, "A" as usize, 1, "B" as usize, 1, "v" as usize, 1, "v" as usize, 1, 0.0, 1.0, 1);
    if (tgg.leakedRuleCount() != 1) return 5;

    let cc: CorrespondenceCoordinator = CorrespondenceCoordinator.create();
    let n0: i32 = cc.addNode("sysml2" as usize, 6, "attr" as usize, 4, "max_Temp" as usize, 8, "a.sysml" as usize, 7);
    let n1: i32 = cc.addNode("modelica" as usize, 8, "param" as usize, 5, "MaxTemp" as usize, 7, "b.mo" as usize, 4);
    cc.setNodeRange(n0, 0.0, 80.0);
    cc.setNodeRange(n1, 100.0, 150.0);
    if (cc.reconcileCorrespondences() != 1) return 6;
    if (cc.diagCount() != 1) return 7;

    let hg: DigitalThreadHypergraph = DigitalThreadHypergraph.create(8);
    if (cc.syncToHypergraph(hg) != 1) return 8;
    if (hg.conflictCount() != 1) return 9;

    let impacted = alloc(16) as i32*;
    let ic: i32 = cc.impactAnalysis(n0, impacted, 4);
    if (ic != 1 || impacted[0] != n1) return 10;
  }
  return 0;
}

export function test_lockfile_diff_and_whatif(): i32 {
  arenaInit(16);
  unsafe {
    let base: ThreadLockfile = ThreadLockfile.create();
    base.addFile("b.mo" as usize, 4, "model B end B;" as usize, 14);
    base.addFile("a.sysml" as usize, 7, "part def A;" as usize, 11);
    base.addLink("sys.temp" as usize, 8, "75.0000" as usize, 7, "C" as usize, 1, ThreadLinkStatus.Sat);
    base.finalize();

    // Order-independent workspace hash check
    let base2: ThreadLockfile = ThreadLockfile.create();
    base2.addFile("a.sysml" as usize, 7, "part def A;" as usize, 11);
    base2.addFile("b.mo" as usize, 4, "model B end B;" as usize, 14);
    base2.addLink("sys.temp" as usize, 8, "75.0000" as usize, 7, "C" as usize, 1, ThreadLinkStatus.Sat);
    base2.finalize();
    let dClean: ThreadLockfileDiff = base.diffAgainst(base2);
    if (!dClean.isClean) return 1;

    let l1Box: usize = alloc(4);
    let l2Box: usize = alloc(4);
    let h1: usize = base.workspaceHashPtr(l1Box);
    let h2: usize = base2.workspaceHashPtr(l2Box);
    if ((l1Box as i32*)[0] != 16 || (l2Box as i32*)[0] != 16) return 2;
    let h1s = h1 as u8*;
    let h2s = h2 as u8*;
    for (let i: i32 = 0; i < 16; i += 1) {
      if (h1s[i] != h2s[i]) return 3;
    }

    // Drift diff test
    let cur: ThreadLockfile = ThreadLockfile.create();
    cur.addFile("a.sysml" as usize, 7, "part def A2;" as usize, 12);
    cur.addFile("b.mo" as usize, 4, "model B end B;" as usize, 14);
    cur.addLink("sys.temp" as usize, 8, "120.0000" as usize, 8, "C" as usize, 1, ThreadLinkStatus.Unsat);
    cur.addLink("sys.mass" as usize, 8, "5.0" as usize, 3, "kg" as usize, 2, ThreadLinkStatus.Sat);
    cur.finalize();
    let d: ThreadLockfileDiff = base.diffAgainst(cur);
    if (d.isClean || d.fileHashChangeCount != 1 || d.changedCount != 1 || d.addedCount != 1 || d.regressedToUnsatCount != 1) return 4;

    // Non-mutating lockfile what-if query
    let wi: WhatIfAnalyzer = WhatIfAnalyzer.create(8, 8);
    let pTemp: i32 = wi.addParam(75.0);
    let rMaxTemp: i32 = wi.addRequirement(pTemp, ConstraintSense.SenseLe, 1.0, 0.0, 100.0);
    let sens: f64 = wi.computeSensitivity(pTemp, rMaxTemp, 0.1);
    if (abs(sens - (-1.0)) > 1.0e-6) return 5;

    let impPtr = alloc(sizeof(WhatIfRequirementImpact) * 2) as WhatIfRequirementImpact*;
    let ic: i32 = wi.previewParameterChange(pTemp, 110.0, impPtr);
    if (ic != 1 || !impPtr[0].beforePassed || impPtr[0].afterPassed || impPtr[0].flip != WhatIfFlip.PassToFail) return 6;

    let linkIdxs = alloc(4) as i32*;
    let reqIdxs = alloc(4) as i32*;
    linkIdxs[0] = 0;
    reqIdxs[0] = rMaxTemp;
    let wiDiff: ThreadLockfileDiff = wi.queryLockfileWhatIf(base, pTemp, 110.0, linkIdxs, reqIdxs, 1);
    if (wiDiff.isClean || wiDiff.changedCount != 1 || wiDiff.regressedToUnsatCount != 1) return 7;
    // Baseline remains completely unmutated
    if (base.overallStatus != ThreadLinkStatus.Sat) return 8;

    let lfBuf = new ByteBuffer(256);
    cur.toJson(lfBuf);
    if (!ptBufContains(lfBuf, "\"overallStatus\":\"UNSAT\"" as u8*)) return 9;
  }
  return 0;
}

export function test_provenance_jsonld_and_provn(): i32 {
  arenaInit(16);
  unsafe {
    let pg: ProvenanceGraph = ProvenanceGraph.create();
    let ag: i32 = pg.addAgent("msc" as usize, 3, ProvAgentKind.SoftwareAgent, "ModelScript" as usize, 11);
    let eReq: i32 = pg.addEntity("req1" as usize, 4, "Requirement" as usize, 11, "T <= 100C" as usize, 9);
    let eMo: i32 = pg.addEntity("mo1" as usize, 3, "ModelicaModel" as usize, 13, "model Thermal end Thermal;" as usize, 26);
    let eRep: i32 = pg.addEntity("rep1" as usize, 4, "Report" as usize, 6, "PASS" as usize, 4);

    let used1 = alloc(4) as i32*;
    let gen1 = alloc(4) as i32*;
    used1[0] = eReq;
    gen1[0] = eMo;
    pg.recordActivity("act1" as usize, 4, "DeriveModel" as usize, 11, ag, used1, 1, gen1, 1);

    let used2 = alloc(4) as i32*;
    let gen2 = alloc(4) as i32*;
    used2[0] = eMo;
    gen2[0] = eRep;
    pg.recordActivity("act2" as usize, 4, "Simulate" as usize, 8, ag, used2, 1, gen2, 1);

    let roots = alloc(16) as i32*;
    let rc: i32 = pg.verifyLineage(eRep, roots, 4);
    if (rc != 1 || roots[0] != eReq) return 1;
    if (pg.verifyLineage(99, roots, 4) != -1) return 2;

    let jBuf = new ByteBuffer(512);
    pg.toJsonLd(jBuf);
    if (!ptBufContains(jBuf, "\"@context\"" as u8*)) return 3;
    if (!ptBufContains(jBuf, "\"prov:Agent\"" as u8*)) return 4;
    if (!ptBufContains(jBuf, "\"prov:SoftwareAgent\"" as u8*)) return 5;
    if (!ptBufContains(jBuf, "\"prov:Activity\"" as u8*)) return 6;
    if (!ptBufContains(jBuf, "\"prov:used\": [\"entity:mo1\"]" as u8*)) return 7;
    if (!ptBufContains(jBuf, "\"prov:wasDerivedFrom\": [\"entity:req1\"]" as u8*)) return 8;
    if (!ptBufContains(jBuf, "\"ms:contentHash\": \"sha256:" as u8*)) return 9;

    let tBuf = new ByteBuffer(512);
    pg.toProvText(tBuf);
    if (!ptBufContains(tBuf, "document\n" as u8*)) return 10;
    if (!ptBufContains(tBuf, "agent(msc," as u8*)) return 11;
    if (!ptBufContains(tBuf, "entity(req1," as u8*)) return 12;
    if (!ptBufContains(tBuf, "activity(act2," as u8*)) return 13;
    if (!ptBufContains(tBuf, "wasDerivedFrom(rep1, mo1)" as u8*)) return 14;
    if (!ptBufContains(tBuf, "endDocument\n" as u8*)) return 15;
  }
  return 0;
}

export function test_gdt_refit_simplex_and_html(): i32 {
  arenaInit(16);
  unsafe {
    let cs = alloc(sizeof(StackContributor) * 2) as StackContributor*;
    cs[0] = StackContributor { partId: 1, direction: 1, nominal: 10.0, tolerance: 0.3, cpk: 1.33 };
    cs[1] = StackContributor { partId: 2, direction: -1, nominal: 9.2, tolerance: 0.4, cpk: 1.33 };
    let wc: ToleranceStackResult = gdtAnalyzeStack(cs, 2, 0.2, 2.0, ToleranceMethod.WorstCase);
    if (abs(wc.nominalClearance - 0.8) > 1.0e-9) return 1;
    if (abs(wc.variation - 0.7) > 1.0e-9) return 2;
    if (wc.isSatisfied || wc.violation != ToleranceViolation.ViolInterference) return 3;
    let rss: ToleranceStackResult = gdtAnalyzeStack(cs, 2, 0.2, 2.0, ToleranceMethod.Rss);
    if (abs(rss.variation - 0.5) > 1.0e-9 || !rss.isSatisfied) return 4;

    let pts = alloc(sizeof(SurfacePoint3D) * 4) as SurfacePoint3D*;
    pts[0] = SurfacePoint3D { x: 5.0, y: 0.0, z: 0.0 };
    pts[1] = SurfacePoint3D { x: -5.0, y: 0.0, z: 0.0 };
    pts[2] = SurfacePoint3D { x: 0.0, y: 5.0, z: 0.0 };
    pts[3] = SurfacePoint3D { x: 0.0, y: -5.0, z: 0.0 };
    let fit: CylinderFitResult = shapeFitCylinderRadius(pts, 4, 4.8, ProjectionPlane.XY);
    if (abs(fit.radius - 5.0) > 1.0e-6 || fit.residualRms > 1.0e-6) return 5;

    let outer = alloc(sizeof(SurfacePoint3D) * 4) as SurfacePoint3D*;
    outer[0] = SurfacePoint3D { x: 7.0, y: 0.0, z: 0.0 };
    outer[1] = SurfacePoint3D { x: -7.0, y: 0.0, z: 0.0 };
    outer[2] = SurfacePoint3D { x: 0.0, y: 7.0, z: 0.0 };
    outer[3] = SurfacePoint3D { x: 0.0, y: -7.0, z: 0.0 };
    let wf: WallThicknessFitResult = shapeFitWallThickness(pts, outer, 4, 1.5);
    if (abs(wf.fittedThickness - 2.0) > 1.0e-6) return 6;

    let scadBuf = new ByteBuffer(128);
    let sysBuf = new ByteBuffer(128);
    shapeEmitWritebackPatch("r_pipe" as usize, 6, 5.0, scadBuf, sysBuf);
    if (!ptBufContains(scadBuf, "r_pipe = 5.0000;" as u8*)) return 7;
    if (!ptBufContains(sysBuf, "attribute def r_pipe : Real = 5.0000;" as u8*)) return 8;

    let rec: PhysicsSimplexReconciler = PhysicsSimplexReconciler.create();
    let p0: i32 = rec.addParameter(0.0, 20.0);
    rec.addProposal(p0, 10.0, 10.0); // higher weight pulls optimal to 10.0
    rec.addProposal(p0, 14.0, 1.0);
    let outVals = alloc(8) as f64*;
    let outDev = alloc(8) as f64*;
    let st: ReconcileStatus = rec.solve(outVals, outDev);
    if (st != ReconcileStatus.Optimal || abs(outVals[0] - 10.0) > 1.0e-6) return 9;

    let hr: HtmlReporter = HtmlReporter.create("Audit <Report>" as usize, 14, "UAV" as usize, 3, "2026-12-22" as usize, 10);
    let stIdx: i32 = hr.addStage("Thermal" as usize, 7, false, false, 12.5, "Hot" as usize, 3);
    hr.addViolation(stIdx, "DO-178C" as usize, 7, "Exceeds <limit>" as usize, 15, -2.5);
    let hBuf = new ByteBuffer(512);
    hr.generateHtml(hBuf);
    if (!ptBufContains(hBuf, "Audit &lt;Report&gt;" as u8*)) return 10;
    if (!ptBufContains(hBuf, "VIOLATIONS DETECTED" as u8*)) return 11;
    if (!ptBufContains(hBuf, "[DO-178C] Exceeds &lt;limit&gt;" as u8*)) return 12;
  }
  return 0;
}
