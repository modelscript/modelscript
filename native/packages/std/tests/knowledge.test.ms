// SPDX-License-Identifier: AGPL-3.0-or-later
// Comprehensive verification suite for @modelscript/std/knowledge (all 13 ported modules + helpers).
import { arenaInit } from "@modelscript/std/mem/arena";
import { knAllocI32, knAllocU8, stdBufLen, stdBufNew } from "@modelscript/std/knowledge/support";
import {
  dlAddFact,
  dlAddJoinRule,
  dlAddNegRule,
  dlEvalFixedPoint,
  dlFactCount,
  dlFindFact,
  dlNew,
  dlRetractToken,
  octAddDiff,
  octAddLower,
  octAddUpper,
  octClose,
  octNew,
  octUpperBound,
  satAddClause,
  satModelVal,
  satNew,
  satSolve,
} from "@modelscript/std/knowledge/verify-lite";
import {
  AllenRelation,
  BfoCategory,
  BfoVocabulary,
  BgpIndex,
  DossierAxiomKind,
  FederatedDossier,
  MfgShaclSuite,
  OntologyModel,
  PolicyEffect,
  PolicyRole,
  PolicyStore,
  PropertyPathOp,
  RdfFormat,
  SemanticAttestation,
  SemanticHistory,
  ShaclConstraint,
  ShaclDatatype,
  ShaclSeverity,
  ShaclValidator,
  SnapshotId,
  SwrlIntBuiltIn,
  SwrlIntEngine,
  TaxonomyIndex,
  TypeReasoner,
  TaxonomyRelation,
  TemporalBridge,
  TermId,
  WarmStartAxiomTag,
  WarmStartSnapshot,
  catAddDependency,
  catAddPort,
  catBlastRadius,
  catNew,
  catPortsCompatible,
  dlIntersectionOf,
  dlSubClassOf,
  dlUnionOf,
  extBytesEq,
  extHash1,
  extHash2,
  extStrLen,
  ontoAddDisjoint,
  ontoAddFact,
  ontoAddSymmetric,
  ontoAddTransitive,
  ontoCheckConnect,
  ontoClassify,
  ontoCompose,
  ontoDynamicNew,
  ontoEmitFlatCheckerMs,
  ontoEmitTurtle,
  ontoEvalRules,
  ontoFactCount,
  ontoHasFact,
  ontoIntern,
  ontoIsSubtype,
  ontoLoadTurtle,
  reasonerAddBoolClause,
  reasonerAddDiff,
  reasonerAddLower,
  reasonerAddSubtype,
  reasonerAddUpper,
  reasonerCheckConsistent,
  reasonerCheckSubtype,
  reasonerNew,
  reasonerUpperBound,
  taxAddSubtype,
  taxComputeIntervals,
  taxIsSubtype,
  taxNew,
} from "@modelscript/std/knowledge/index";

export function test_taxonomy(): i32 {
  arenaInit(64);
  let t: usize = taxNew(32);
  taxAddSubtype(t, 1, 2);
  taxAddSubtype(t, 2, 3);
  taxAddSubtype(t, 1, 4);
  taxComputeIntervals(t);
  if (!taxIsSubtype(t, 3, 1)) return 1;
  if (!taxIsSubtype(t, 3, 2)) return 2;
  if (!taxIsSubtype(t, 4, 1)) return 3;
  if (taxIsSubtype(t, 1, 3)) return 4;
  if (taxIsSubtype(t, 3, 4)) return 5;
  unsafe {
    let idx = t as TaxonomyIndex;
    if (idx.relation(3, 1) != TaxonomyRelation.Subtype) return 6;
    if (idx.relation(1, 3) != TaxonomyRelation.Supertype) return 7;
    if (idx.relation(2, 2) != TaxonomyRelation.Equal) return 8;
    if (idx.relation(3, 4) != TaxonomyRelation.Unrelated) return 9;
  }
  return 0;
}

export function test_verify_lite_octagon_sat_datalog(): i32 {
  arenaInit(64);
  let o: usize = octNew(4);
  octAddLower(o, 0, 5);
  octAddUpper(o, 1, 10);
  octAddDiff(o, 0, 1, 2);
  if (!octClose(o)) return 1;
  if (octUpperBound(o, 1) != 10) return 2;

  let o2: usize = octNew(2);
  octAddLower(o2, 0, 20);
  octAddUpper(o2, 0, 10);
  if (octClose(o2)) return 3;

  let s: usize = satNew(3);
  let cl: i32* = knAllocI32(4);
  unsafe {
    cl[0] = 1;
    cl[1] = 2;
    satAddClause(s, cl, 2);
    cl[0] = -1;
    cl[1] = 2;
    satAddClause(s, cl, 2);
  }
  if (satSolve(s) != 1) return 4;
  if (satModelVal(s, 2) != 1) return 5;

  let s2: usize = satNew(2);
  unsafe {
    cl[0] = 1;
    satAddClause(s2, cl, 1);
    cl[0] = -1;
    satAddClause(s2, cl, 1);
  }
  if (satSolve(s2) != 0) return 6;

  let dl: usize = dlNew(128, 32);
  dlAddFact(dl, 1, 1, 2, 0, 2);
  dlAddFact(dl, 1, 2, 3, 0, 4);
  dlAddJoinRule(dl, 0, 2, 1, -1, 0, 0, 1, 2, 0);
  dlAddJoinRule(dl, 0, 2, 2, 1, 2, 1, 1, 5, 0);
  dlAddFact(dl, 3, 2, 0, 0, 2);
  dlAddNegRule(dl, 1, 4, 2, 3, 2, 1, 0, 0, 2, 0, 0);
  let derived: i32 = dlEvalFixedPoint(dl);
  if (derived <= 0) return 7;
  if (dlFindFact(dl, 2, 1, 3, 0) < 0) return 8;
  if (dlFindFact(dl, 4, 3, 0, 0) < 0) return 9;
  if (dlFindFact(dl, 4, 2, 0, 0) >= 0) return 10;
  let beforeCnt: i32 = dlFactCount(dl);
  let retCnt: i32 = dlRetractToken(dl, 1);
  if (retCnt <= 0) return 11;
  if (dlFactCount(dl) >= beforeCnt) return 12;
  return 0;
}

export function test_reasoner(): i32 {
  arenaInit(64);
  let r: usize = reasonerNew(4, 4, 16);
  reasonerAddSubtype(r, 1, 2);
  reasonerAddSubtype(r, 2, 3);
  reasonerAddLower(r, 0, 10);
  reasonerAddUpper(r, 0, 25);
  reasonerAddDiff(r, 1, 0, 5);
  let cl: i32* = knAllocI32(2);
  unsafe {
    cl[0] = 1;
    cl[1] = 2;
    reasonerAddBoolClause(r, cl, 2);
  }
  if (!reasonerCheckConsistent(r)) return 1;
  if (!reasonerCheckSubtype(r, 3, 1)) return 2;
  if (reasonerCheckSubtype(r, 1, 3)) return 3;
  if (reasonerUpperBound(r, 1) != 30) return 4;

  let r2: usize = reasonerNew(2, 2, 4);
  unsafe {
    cl[0] = 1;
    reasonerAddBoolClause(r2, cl, 1);
    cl[0] = -1;
    reasonerAddBoolClause(r2, cl, 1);
  }
  if (reasonerCheckConsistent(r2)) return 5;
  return 0;
}

export function test_ontology_dl_catalog(): i32 {
  arenaInit(64);
  let o: usize = ontoDynamicNew();
  let cPort: i32 = 0;
  let cElec: i32 = 0;
  let cTherm: i32 = 0;
  let cPin: i32 = 0;
  let rConn: i32 = 0;
  let n1: i32 = 0;
  let n2: i32 = 0;
  let n3: i32 = 0;
  let isA: i32 = 0;
  unsafe {
    cPort = ontoIntern(o, "Port" as usize, 4);
    cElec = ontoIntern(o, "ElectricalPort" as usize, 14);
    cTherm = ontoIntern(o, "ThermalPort" as usize, 11);
    cPin = ontoIntern(o, "Pin" as usize, 3);
    rConn = ontoIntern(o, "connectedTo" as usize, 11);
    n1 = ontoIntern(o, "p1" as usize, 2);
    n2 = ontoIntern(o, "p2" as usize, 2);
    n3 = ontoIntern(o, "p3" as usize, 2);
    isA = ontoIntern(o, "isA" as usize, 3);
    dlSubClassOf(o, "ElectricalPort" as usize, 14, "Port" as usize, 4);
    dlSubClassOf(o, "ThermalPort" as usize, 11, "Port" as usize, 4);
    dlSubClassOf(o, "Pin" as usize, 3, "ElectricalPort" as usize, 14);
    let uId: i32 = dlUnionOf(o, "EnergyPort" as usize, 10, "ElectricalPort" as usize, 14, "ThermalPort" as usize, 11);
    if (uId <= 0) return 1;
    let iId: i32 = dlIntersectionOf(o, "HybridPort" as usize, 10, "ElectricalPort" as usize, 14, "ThermalPort" as usize, 11);
    if (iId <= 0) return 2;
  }
  ontoAddDisjoint(o, cElec, cTherm);
  ontoAddTransitive(o, rConn);
  ontoAddSymmetric(o, rConn);
  ontoAddFact(o, rConn, n1, n2, 0, 2);
  ontoAddFact(o, rConn, n2, n3, 0, 4);
  ontoAddFact(o, isA, n1, cPin, 0, 1);

  if (!ontoClassify(o)) return 3;
  if (!ontoIsSubtype(o, cPin, cPort)) return 4;
  if (!ontoCheckConnect(o, cPin, cElec)) return 5;
  if (ontoCheckConnect(o, cElec, cTherm)) return 6;

  let derived: i32 = ontoEvalRules(o);
  if (derived <= 0) return 7;
  if (!ontoHasFact(o, rConn, n1, n3, 0)) return 8;
  if (!ontoHasFact(o, rConn, n3, n1, 0)) return 9;
  if (ontoFactCount(o) <= 0) return 10;

  let cat: usize = catNew(o);
  catAddPort(cat, 1, 0, cPin);
  catAddPort(cat, 2, 0, cElec);
  catAddPort(cat, 3, 0, cTherm);
  if (!catPortsCompatible(cat, 0, 1)) return 11;
  if (catPortsCompatible(cat, 0, 2)) return 12;
  catAddDependency(cat, 1, 2);
  catAddDependency(cat, 2, 4);
  catAddDependency(cat, 1, 3);
  let impacted: i32* = knAllocI32(16);
  let icnt: i32 = catBlastRadius(cat, 1, 16, impacted);
  if (icnt != 3) return 13;

  let buf: u8* = knAllocU8(4096);
  let written: i32 = 0;
  unsafe {
    written = ontoEmitTurtle(o, buf as usize, 4096);
  }
  if (written <= 20) return 14;
  let o2: usize = ontoDynamicNew();
  let triples: i32 = 0;
  unsafe {
    triples = ontoLoadTurtle(o2, buf as usize, written);
  }
  if (triples <= 0) return 15;
  let composed: usize = ontoCompose(o, o2);
  if (composed == 0) return 16;
  if (!ontoClassify(composed)) return 17;
  let flatLen: i32 = 0;
  unsafe {
    flatLen = ontoEmitFlatCheckerMs(o, buf as usize, 4096);
  }
  if (flatLen <= 20) return 18;
  return 0;
}

export function test_shacl(): i32 {
  arenaInit(64);
  unsafe {
    let v: ShaclValidator = ShaclValidator.create(0 as OntologyModel);
    let clsSensor: TermId = v.intern("Sensor" as usize, 6);
    let pTemp: TermId = v.intern("temp" as usize, 4);
    let pCode: TermId = v.intern("code" as usize, 4);
    let rdfType: TermId = v.intern("rdf:type" as usize, 8);
    let s1: TermId = v.intern("s1" as usize, 2);
    let s2: TermId = v.intern("s2" as usize, 2);
    let lexOk: usize = "25.5" as usize;
    let lexBad: usize = "150.0" as usize;
    let codeOk: usize = "AB-12" as usize;
    let codeBad: usize = "bad" as usize;
    let pat: usize = "^[A-Z]{2}-[0-9]{2}$" as usize;
    v.addTriple(s1, rdfType, clsSensor);
    v.addTriple(s2, rdfType, clsSensor);
    v.addDataTriple(s1, pTemp, lexOk, 4, ShaclDatatype.XsdDecimal, 25.5, true);
    v.addDataTriple(s2, pTemp, lexBad, 5, ShaclDatatype.XsdDecimal, 150.0, true);
    v.addDataTriple(s1, pCode, codeOk, 5, ShaclDatatype.XsdString, 0.0, false);
    v.addDataTriple(s2, pCode, codeBad, 3, ShaclDatatype.XsdString, 0.0, false);
    v.addMinCount(clsSensor, pTemp, 1, ShaclSeverity.Violation);
    v.addRange(clsSensor, pTemp, ShaclConstraint.MaxInclusive, 100.0, ShaclSeverity.Violation);
    v.addPattern(clsSensor, pCode, pat, 17, ShaclSeverity.Warning);

    let report = v.validate();
    if (report.isConforming()) return 1;
    if (report.violationCount < 1) return 2;
    let b = stdBufNew(256);
    let formatted: i32 = report.formatText(b, v);
    if (formatted <= 0) return 3;
    if (stdBufLen(b) <= 0) return 4;
  }
  return 0;
}

export function test_sparql_bgp(): i32 {
  arenaInit(64);
  let idx: BgpIndex = BgpIndex.create(64);
  let a: i32 = 0;
  let b: i32 = 0;
  let c: i32 = 0;
  let pNext: i32 = 0;
  unsafe {
    a = idx.intern("A" as usize, 1) as i32;
    b = idx.intern("B" as usize, 1) as i32;
    c = idx.intern("C" as usize, 1) as i32;
    pNext = idx.intern("next" as usize, 4) as i32;
  }
  if (!idx.addTriple(a, pNext, b)) return 1;
  if (!idx.addTriple(b, pNext, c)) return 2;

  let reachable: i32* = knAllocI32(16);
  let cnt: i32 = idx.evalPropertyPath(pNext, PropertyPathOp.Plus, a, 0, reachable, 16);
  if (cnt != 2) return 3;

  let buf = stdBufNew(512);
  let nTtl: i32 = idx.exportRdf(buf, RdfFormat.Turtle);
  if (nTtl <= 20) return 4;
  let nNt: i32 = idx.exportRdf(buf, RdfFormat.NTriples);
  if (nNt <= 10) return 5;
  return 0;
}

export function test_bfo_and_mfg_shacl(): i32 {
  arenaInit(64);
  let oPtr: usize = ontoDynamicNew();
  unsafe {
    let bfo: BfoVocabulary = BfoVocabulary.create(oPtr as OntologyModel);
    let qId: i32 = bfo.getCategoryId(BfoCategory.Quality) as i32;
    let contId: i32 = bfo.getCategoryId(BfoCategory.Continuant) as i32;
    if (qId <= 0 || contId <= 0) return 1;
    if (!ontoClassify(oPtr)) return 2;
    if (!ontoIsSubtype(oPtr, qId, contId)) return 3;

    let suite: MfgShaclSuite = MfgShaclSuite.create(0 as ShaclValidator);
    let pCls: TermId = suite.validator.intern("Shaft" as usize, 5);
    let pType: TermId = suite.validator.intern("rdf:type" as usize, 8);
    let sh1: TermId = suite.validator.intern("shaft1" as usize, 6);
    let dVal: usize = "10.0" as usize;
    suite.validator.addTriple(sh1, pType, pCls);
    suite.validator.addDataTriple(sh1, suite.propToleranceMinMm, dVal, 4, ShaclDatatype.XsdDecimal, 10.0, true);
    suite.addToleranceBound(pCls, 9.5, 10.5, ShaclSeverity.Violation);
    let rep = suite.validate();
    if (!rep.isConforming()) return 4;
  }
  return 0;
}

export function test_swrl_int_engine(): i32 {
  arenaInit(64);
  let eng: SwrlIntEngine = SwrlIntEngine.create(8);
  let cMach: i32 = 0;
  let cOver: i32 = 0;
  let pTemp: i32 = 0;
  let m1: i32 = 0;
  unsafe {
    cMach = eng.intern("Machine" as usize, 7) as i32;
    cOver = eng.intern("Overheated" as usize, 10) as i32;
    pTemp = eng.intern("temp" as usize, 4) as i32;
    m1 = eng.intern("m1" as usize, 2) as i32;
  }
  eng.addClassAssertion(cMach, m1);
  eng.addDataAssertion(m1, pTemp, 95);
  let rId: i32 = eng.beginRule();
  eng.addBodyClass(rId, cMach, -1);
  eng.addBodyDataProp(rId, pTemp, -1, -2, false);
  eng.addBodyBuiltIn(rId, SwrlIntBuiltIn.GreaterThan, -2, 80, 0, true, false);
  eng.addHeadClass(rId, cOver, -1);
  let derived: i32 = eng.evalFixpoint(8);
  if (derived <= 0) return 1;
  if (!eng.hasClassAssertion(cOver, m1)) return 2;
  return 0;
}

export function test_policy_attestation_dossier(): i32 {
  arenaInit(64);
  let ps: PolicyStore = PolicyStore.create(16);
  let resA: i32 = 10;
  let actRead: i32 = 1;
  let actWrite: i32 = 2;
  unsafe {
    ps.addRbacRule("allow_read" as usize, 10, PolicyRole.Engineer, resA, actRead, PolicyEffect.Allow);
    ps.addRbacRule("deny_write" as usize, 10, PolicyRole.Engineer, resA, actWrite, PolicyEffect.Deny);
  }
  if (!ps.evaluateAccess(PolicyRole.Engineer, resA, actRead)) return 1;
  if (ps.evaluateAccess(PolicyRole.Engineer, resA, actWrite)) return 2;

  let oPtr: usize = ontoDynamicNew();
  unsafe {
    let payload: usize = "model-payload-v1" as usize;
    let prof: usize = "shacl-core" as usize;
    let sha: usize = "abc1234" as usize;
    let ts: usize = "2026-12-22T00:00:00Z" as usize;
    let sa: SemanticAttestation = SemanticAttestation.create(payload, 16, prof, 10, true, 0, 1, sha, 7, ts, 20);
    if (!sa.verify()) return 3;
    let dossier: FederatedDossier = FederatedDossier.create("acme" as usize, 4, sa);
    dossier.addAxiom(DossierAxiomKind.SubClassOf, "Valve" as usize, 5, "Component" as usize, 9, 0, 0);
    let imp = dossier.verifyAndImport(oPtr as OntologyModel, false);
    if (!imp.trusted) return 4;
    if (imp.importedCount != 1) return 5;
  }
  return 0;
}

export function test_temporal_and_warm_start(): i32 {
  arenaInit(64);
  let sh: SemanticHistory = SemanticHistory.create(8);
  unsafe {
    let snap1: SnapshotId = sh.beginSnapshot("rev1" as usize, 4, "2026-12-22T00:00:00Z" as usize, 20, "@prefix a: <#> ." as usize, 16);
    sh.addChangedFile(snap1, "src/a.ms" as usize, 8);
  }
  if (sh.snapCount != 1) return 1;

  let tb: TemporalBridge = TemporalBridge.create(16);
  tb.addConstraint(AllenRelation.Before, 1, 2, 1, 100);
  tb.addConstraint(AllenRelation.Before, 2, 3, 1, 100);
  if (!tb.checkConsistent()) return 2;
  tb.addConstraint(AllenRelation.Before, 3, 1, 1, 100);
  if (tb.checkConsistent()) return 3;

  let dstPtr: usize = ontoDynamicNew();
  unsafe {
    let ws: WarmStartSnapshot = WarmStartSnapshot.create("hash01" as usize, 6);
    ws.addSimpleAxiom(WarmStartAxiomTag.SubClassOf, "Motor" as usize, 5, "Actuator" as usize, 8, 0, 0, "m.ms" as usize, 4);
    let hyd: i32 = ws.hydrateOntology(dstPtr as OntologyModel);
    if (hyd != 1) return 4;
  }
  if (!ontoClassify(dstPtr)) return 5;
  return 0;
}

export function test_ext_helpers(): i32 {
  unsafe {
    if (extStrLen("modelscript" as u8*) != 11) return 1;
    if (!extBytesEq("abc" as usize, 3, "abc" as usize, 3)) return 2;
    if (extBytesEq("abc" as usize, 3, "abd" as usize, 3)) return 3;
    if (extHash1(42) < 0 || extHash2(1, 2) < 0) return 4;
  }
  return 0;
}
