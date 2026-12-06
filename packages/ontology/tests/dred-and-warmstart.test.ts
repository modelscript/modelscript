// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  applyCstSemanticMetadata,
  bgpIndexRemoveFact,
  compactBgpIndex,
  compileIntSwrlIndex,
  computeWorkspaceSnapshotKey,
  createMemorySnapshotStorage,
  createWarmStartSnapshot,
  DerivationCountTable,
  deserializeWarmStartSnapshot,
  enrichSymbolIndexFromSource,
  evaluateSwrlBodyInt,
  evaluateSwrlBodyIntAsRecords,
  getBfoIofCoreAxioms,
  getDefaultEngineeringSwrlRules,
  IntEntityDictionary,
  isSymbolIndexCstEnriched,
  PackedSoAAxiomStore,
  PHYSICAL_DOMAINS,
  RELATIONS,
  restoreFromWarmStartSnapshot,
  WasmOntologyReasoner,
  WasmOntologyStore,
  type OntologySymbolIndex,
  type OWL2Axiom,
  type SWRLAtom,
} from "../src/index.js";

test("Counting DRed incrementally retracts ABox chains with SWRL and domain/range while preserving multi-supported facts and BGP index", () => {
  const reasoner = new WasmOntologyReasoner();
  const base: OWL2Axiom[] = [
    ...getBfoIofCoreAxioms(),
    ...getDefaultEngineeringSwrlRules(),
    { type: "ObjectPropertyDomain", propertyIri: "iof:drives", domainIri: "modelica:Actuator" },
    { type: "IndividualDeclaration", iri: "modelica:p1" },
    { type: "IndividualDeclaration", iri: "sysml2:p2" },
    { type: "IndividualDeclaration", iri: "sysml2:p3" },
    { type: "ClassAssertion", individualIri: "modelica:p1", classIri: PHYSICAL_DOMAINS.ElectricalPort },
    { type: "ClassAssertion", individualIri: "sysml2:p3", classIri: PHYSICAL_DOMAINS.ElectricalPort },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: RELATIONS.connected_to,
      subjectIri: "modelica:p1",
      objectIri: "sysml2:p2",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: "iof:drives",
      subjectIri: "modelica:p1",
      objectIri: "sysml2:p2",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: RELATIONS.connected_to,
      subjectIri: "sysml2:p3",
      objectIri: "sysml2:sharedNode",
    },
    {
      type: "ClassAssertion",
      individualIri: "sysml2:sharedNode",
      classIri: PHYSICAL_DOMAINS.ElectricalPort,
    },
  ];

  reasoner.loadOntology(base);
  reasoner.classify();

  // Prime the BGP covering index before retraction
  const initialBgp = reasoner.queryBgp({
    patterns: [{ subject: "?x", predicate: "rdf:type", object: PHYSICAL_DOMAINS.ElectricalPort }],
  });
  assert.ok(initialBgp.bindings.some((r) => r["?x"] === "sysml2:p2"));

  // Retract p1 --connected_to--> p2 and p1 --iof:drives--> p2 while p3 --connected_to--> sharedNode remains
  reasoner.applyDelta({
    assertions: [],
    retractions: [
      {
        type: "ObjectPropertyAssertion",
        propertyIri: RELATIONS.connected_to,
        subjectIri: "modelica:p1",
        objectIri: "sysml2:p2",
      },
      {
        type: "ObjectPropertyAssertion",
        propertyIri: "iof:drives",
        subjectIri: "modelica:p1",
        objectIri: "sysml2:p2",
      },
    ],
  });

  assert.equal(reasoner.isClassified, true, "ABox retraction with SWRL + domain rules should stay incremental");

  // Single-support derived facts on p2 & p1 must vanish
  const afterElec = reasoner.query({ type: "instances", iri: PHYSICAL_DOMAINS.ElectricalPort });
  assert.equal(afterElec.bindings.includes("sysml2:p2"), false, "Derived ElectricalPort on p2 must retract");
  assert.equal(afterElec.bindings.includes("sysml2:sharedNode"), true, "Direct ElectricalPort on sharedNode survives");

  const afterActuators = reasoner.query({ type: "instances", iri: "modelica:Actuator" });
  assert.equal(afterActuators.bindings.includes("modelica:p1"), false, "Domain inference Actuator on p1 must retract");

  // BGP index must reflect removals in-place without stale hits
  const afterBgp = reasoner.queryBgp({
    patterns: [{ subject: "sysml2:p2", predicate: "rdf:type", object: PHYSICAL_DOMAINS.ElectricalPort }],
  });
  assert.equal(afterBgp.bindings.length, 0);

  // Verify DerivationCountTable & bgpIndexRemoveFact unit behavior directly
  const counts = new DerivationCountTable();
  const kA = DerivationCountTable.factKey("a", "p", "b");
  const kD = DerivationCountTable.factKey("d", "q", "e");
  assert.equal(counts.recordAssertion(kA), true);
  assert.equal(counts.recordDerivation(kD, [kA]), true);
  assert.deepEqual(counts.retractAssertion(kA).sort(), [kA, kD].sort());
  assert.equal(
    bgpIndexRemoveFact(
      {
        allFacts: [{ s: "a", p: "p", o: "b" }],
        exactSet: new Set(["a\0p\0b"]),
        bySubjPred: new Map([["a\0p", ["b"]]]),
        byPredObj: new Map([["p\0b", ["a"]]]),
        bySubjObj: new Map([["a\0b", ["p"]]]),
        byPred: new Map([["p", [{ s: "a", o: "b" }]]]),
        bySubj: new Map([["a", [{ p: "p", o: "b" }]]]),
        byObj: new Map([["b", [{ s: "a", p: "p" }]]]),
      },
      "a",
      "p",
      "b",
    ),
    true,
  );
});

test("Warm-start binary snapshot roundtrips cleanly, detects tampering, and PackedSoAAxiomStore scales to 50k triples", () => {
  const reasoner = new WasmOntologyReasoner();
  const axioms: OWL2Axiom[] = [
    ...getBfoIofCoreAxioms(),
    { type: "ClassDeclaration", iri: "modelica:Motor" },
    { type: "SubClassOf", subClassIri: "modelica:Motor", superClassIri: "iof:EngineeredSystem" },
    { type: "IndividualDeclaration", iri: "modelica:motor1" },
    { type: "ClassAssertion", individualIri: "modelica:motor1", classIri: "modelica:Motor" },
  ];
  reasoner.loadOntology(axioms);
  reasoner.classify();

  const bytes = createWarmStartSnapshot(reasoner, axioms, "ws-hash-abc123");
  const decoded = deserializeWarmStartSnapshot(bytes);
  assert.equal(decoded.header.workspaceHash, "ws-hash-abc123");
  assert.equal(decoded.axioms.length, axioms.length);
  assert.ok(decoded.classSuperClosure["modelica:Motor"]?.includes("iof:EngineeredSystem"));

  const restoredReasoner = new WasmOntologyReasoner();
  let classifyInvoked = false;
  const origClassify = restoredReasoner.classify.bind(restoredReasoner);
  restoredReasoner.classify = () => {
    classifyInvoked = true;
    origClassify();
  };
  const restoreInfo = restoreFromWarmStartSnapshot(restoredReasoner, bytes);
  assert.equal(restoreInfo.restored, true);
  assert.equal(
    restoreInfo.hydratedWithoutClassify,
    true,
    "restoreFromWarmStartSnapshot must hydrate without calling classify()",
  );
  assert.equal(classifyInvoked, false);
  assert.equal(restoreInfo.axiomCount, axioms.length);
  assert.equal(restoredReasoner.isClassified, true);
  assert.ok(
    restoredReasoner.query({ type: "instances", iri: "iof:EngineeredSystem" }).bindings.includes("modelica:motor1"),
  );
  assert.ok(
    restoredReasoner.query({ type: "superclasses", iri: "modelica:Motor" }).bindings.includes("iof:EngineeredSystem"),
  );

  // Corrupted byte must throw checksum error
  const tampered = new Uint8Array(bytes);
  tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
  assert.throws(() => deserializeWarmStartSnapshot(tampered), /checksum/i);

  // PackedSoAAxiomStore 50,000-row benchmark + indexing check
  const soa = new PackedSoAAxiomStore();
  const t0 = performance.now();
  for (let i = 0; i < 50_000; i++) {
    soa.insertPacked(1, `ns:subj_${i % 1000}`, "iof:connected_to", `ns:obj_${(i + 1) % 1000}`);
  }
  const elapsedMs = performance.now() - t0;
  assert.equal(soa.count, 50_000);
  assert.ok(elapsedMs < 250, `PackedSoAAxiomStore 50k inserts took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(soa.queryBySubject(soa.intern("ns:subj_0")).length, 50);
  assert.ok(soa.memoryBytes >= 50_000 * 24);
});

test("IntEntityDictionary and compileIntSwrlIndex evaluate conjunctive SWRL joins cleanly", () => {
  const dict = new IntEntityDictionary();
  const idA = dict.intern("modelica:A");
  assert.equal(dict.intern("modelica:A"), idA);
  assert.equal(dict.resolve(idA), "modelica:A");
  assert.equal(dict.resolve(0), undefined);

  const state: Parameters<typeof compileIntSwrlIndex>[0] = {
    axioms: [],
    classes: new Map(),
    disjointPairs: new Set(),
    objectProperties: new Set([RELATIONS.connected_to]),
    dataProperties: new Set(),
    transitiveProperties: new Set(),
    functionalObjectProperties: new Set(),
    sameIndividualGroups: new Map(),
    individualTypes: new Map([
      ["modelica:p1", new Set([PHYSICAL_DOMAINS.ElectricalPort])],
      ["modelica:p2", new Set([PHYSICAL_DOMAINS.ElectricalPort])],
    ]),
    classToIndividuals: new Map([[PHYSICAL_DOMAINS.ElectricalPort, new Set(["modelica:p1", "modelica:p2"])]]),
    objectPropertyAssertions: new Map([
      [
        RELATIONS.connected_to,
        [
          { subjectIri: "modelica:p1", objectIri: "sysml2:load1" },
          { subjectIri: "modelica:p2", objectIri: "sysml2:load2" },
        ],
      ],
    ]),
    objectPropBySubj: new Map([
      [
        RELATIONS.connected_to,
        new Map([
          ["modelica:p1", new Set(["sysml2:load1"])],
          ["modelica:p2", new Set(["sysml2:load2"])],
        ]),
      ],
    ]),
    objectPropByObj: new Map([
      [
        RELATIONS.connected_to,
        new Map([
          ["sysml2:load1", new Set(["modelica:p1"])],
          ["sysml2:load2", new Set(["modelica:p2"])],
        ]),
      ],
    ]),
    dataPropertyAssertions: new Map(),
    dataPropBySubj: new Map(),
    functionalDataProperties: new Set(),
    inverseFunctionalObjectProperties: new Set(),
    reflexiveProperties: new Set(),
    asymmetricProperties: new Set(),
    irreflexiveProperties: new Set(),
    disjointPropertyPairs: new Set(),
    subObjectPropertyEdges: new Map(),
    subDataPropertyEdges: new Map(),
    objectPropertyDomains: new Map(),
    objectPropertyRanges: new Map(),
    dataPropertyDomains: new Map(),
    dataPropertyRanges: new Map(),
    negativeObjectAssertions: [],
    negativeDataAssertions: [],
    rawDataPropertyAssertions: [],
    subPropertyChains: [],
    qualifiedCardinalities: [],
    linearConstraints: [],
    objectOneOfMap: new Map(),
    differentIndividualPairs: new Set(),
    swrlRules: [],
  };

  const compiled = compileIntSwrlIndex(state);
  const body: SWRLAtom[] = [
    { type: "ClassAtom", classIri: PHYSICAL_DOMAINS.ElectricalPort, argument: "?p" },
    { type: "IndividualPropertyAtom", propertyIri: RELATIONS.connected_to, argument1: "?p", argument2: "?target" },
  ];

  const rawRes = evaluateSwrlBodyInt(compiled, body);
  assert.equal(rawRes.rowCount, 2);
  const records = evaluateSwrlBodyIntAsRecords(compiled, body);
  assert.equal(records.length, 2);
  assert.ok(records.some((r) => r["?p"] === "modelica:p1" && r["?target"] === "sysml2:load1"));
  assert.ok(records.some((r) => r["?p"] === "modelica:p2" && r["?target"] === "sysml2:load2"));
});

test("WasmOntologyReasoner.setIntSwrlThreshold activates int-SWRL joins and WasmOntologyStore.setPureSoaMode scales without JS axiom retention", () => {
  const reasoner = new WasmOntologyReasoner();
  reasoner.setIntSwrlThreshold(1);
  reasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    ...getDefaultEngineeringSwrlRules(),
    { type: "IndividualDeclaration", iri: "modelica:p1" },
    { type: "IndividualDeclaration", iri: "sysml2:p2" },
    { type: "ClassAssertion", individualIri: "modelica:p1", classIri: PHYSICAL_DOMAINS.ElectricalPort },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: RELATIONS.connected_to,
      subjectIri: "modelica:p1",
      objectIri: "sysml2:p2",
    },
  ]);
  reasoner.classify();
  assert.ok(
    reasoner.query({ type: "instances", iri: PHYSICAL_DOMAINS.ElectricalPort }).bindings.includes("sysml2:p2"),
    "int-SWRL engine wired into classify() must derive ElectricalPort",
  );

  // Also check pure-SoA mode on WasmOntologyStore (10,000 axioms packed with 0 JS axiom array retention)
  const store = new WasmOntologyStore();
  store.setPureSoaMode(true);
  assert.equal(store.isPureSoaMode, true);
  const batch: OWL2Axiom[] = [];
  for (let i = 0; i < 10_000; i++) {
    batch.push({
      type: "ObjectPropertyAssertion",
      propertyIri: RELATIONS.connected_to,
      subjectIri: `modelica:n_${i}`,
      objectIri: `sysml2:m_${i}`,
    });
  }
  store.addAxioms("modelica", batch);
  assert.equal(store.size, 10_000);
  assert.equal(store.axioms.length, 0, "pure-SoA mode must avoid retaining JS OWL2Axiom array objects");
  assert.ok((store.soaStore?.count ?? 0) === 10_000);
  store.clear();
  assert.equal(store.size, 0);
});

test("Audit regressions: warm-start SWRL retraction soundness, constant SWRL seeding, pure-SoA partition replacement, and O(1) old BGP fact removal", () => {
  // 1. Retracting a SWRL-supporting edge after warm-start hydration must cascade-retract the derived type
  const orig = new WasmOntologyReasoner();
  const baseAxioms: OWL2Axiom[] = [
    ...getBfoIofCoreAxioms(),
    ...getDefaultEngineeringSwrlRules(),
    { type: "IndividualDeclaration", iri: "modelica:srcPort" },
    { type: "IndividualDeclaration", iri: "sysml2:dstPort" },
    { type: "ClassAssertion", individualIri: "modelica:srcPort", classIri: PHYSICAL_DOMAINS.ElectricalPort },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: RELATIONS.connected_to,
      subjectIri: "modelica:srcPort",
      objectIri: "sysml2:dstPort",
    },
  ];
  orig.loadOntology(baseAxioms);
  orig.classify();
  assert.ok(
    orig.query({ type: "instances", iri: PHYSICAL_DOMAINS.ElectricalPort }).bindings.includes("sysml2:dstPort"),
  );

  const snap = createWarmStartSnapshot(orig, baseAxioms, "audit-ws");
  const hydrated = new WasmOntologyReasoner();
  const restored = restoreFromWarmStartSnapshot(hydrated, snap);
  assert.equal(restored.hydratedWithoutClassify, true);
  assert.ok(
    hydrated.query({ type: "instances", iri: PHYSICAL_DOMAINS.ElectricalPort }).bindings.includes("sysml2:dstPort"),
  );

  hydrated.applyDelta({
    assertions: [],
    retractions: [
      {
        type: "ObjectPropertyAssertion",
        propertyIri: RELATIONS.connected_to,
        subjectIri: "modelica:srcPort",
        objectIri: "sysml2:dstPort",
      },
    ],
  });
  assert.equal(
    hydrated.query({ type: "instances", iri: PHYSICAL_DOMAINS.ElectricalPort }).bindings.includes("sysml2:dstPort"),
    false,
    "Retracting connected_to after warm-start hydration must remove SWRL-derived ElectricalPort",
  );

  // 2. Constant-argument ClassAtom SWRL rule fires during incremental delta-seeded evaluation
  const constReasoner = new WasmOntologyReasoner();
  constReasoner.loadOntology([
    ...getBfoIofCoreAxioms(),
    {
      type: "SwrlRule",
      ruleIri: "test:ConstantBusRule",
      body: [{ type: "ClassAtom", classIri: PHYSICAL_DOMAINS.ElectricalPort, argument: "modelica:MainBus" }],
      head: [{ type: "ClassAtom", classIri: "iof:SafetyCriticalComponent", argument: "modelica:MainBus" }],
    },
  ]);
  constReasoner.classify();
  constReasoner.applyDelta({
    assertions: [
      { type: "IndividualDeclaration", iri: "modelica:MainBus" },
      { type: "ClassAssertion", individualIri: "modelica:MainBus", classIri: PHYSICAL_DOMAINS.ElectricalPort },
    ],
    retractions: [],
  });
  assert.equal(constReasoner.isClassified, true);
  assert.ok(
    constReasoner
      .query({ type: "instances", iri: "iof:SafetyCriticalComponent" })
      .bindings.includes("modelica:MainBus"),
    "Constant-argument SWRL body atom must fire in delta-seeded incremental mode",
  );

  // 3. Pure-SoA mode replaces partition rows cleanly on repeated setAxioms() without duplicate growth
  const soaStore = new WasmOntologyStore();
  soaStore.setPureSoaMode(true);
  soaStore.setAxioms("file://a.mo", [
    { type: "ObjectPropertyAssertion", propertyIri: RELATIONS.connected_to, subjectIri: "m:a1", objectIri: "m:a2" },
    { type: "ObjectPropertyAssertion", propertyIri: RELATIONS.connected_to, subjectIri: "m:a2", objectIri: "m:a3" },
  ]);
  assert.equal(soaStore.size, 2);
  // Identical re-set is a no-op
  const noop = soaStore.setAxioms("file://a.mo", [
    { type: "ObjectPropertyAssertion", propertyIri: RELATIONS.connected_to, subjectIri: "m:a1", objectIri: "m:a2" },
    { type: "ObjectPropertyAssertion", propertyIri: RELATIONS.connected_to, subjectIri: "m:a2", objectIri: "m:a3" },
  ]);
  assert.equal(noop.assertions.length, 0);
  assert.equal(soaStore.size, 2);
  // Replacing partition with 1 axiom tombstones prior 2 rows
  soaStore.setAxioms("file://a.mo", [
    { type: "ObjectPropertyAssertion", propertyIri: RELATIONS.connected_to, subjectIri: "m:a1", objectIri: "m:a9" },
  ]);
  assert.equal(soaStore.size, 1);
  assert.equal(soaStore.soaStore?.queryBySubject(soaStore.soaStore.intern("m:a2")).length, 0);

  // 4. Retracting an OLD fact (index 0 of >200 facts) from live BGP index stays accurate via exactSet tombstones
  const bgpReasoner = new WasmOntologyReasoner();
  const many: OWL2Axiom[] = [];
  for (let i = 0; i < 300; i++) {
    many.push({
      type: "ObjectPropertyAssertion",
      propertyIri: RELATIONS.connected_to,
      subjectIri: `m:old_${i}`,
      objectIri: `m:dst_${i}`,
    });
  }
  bgpReasoner.loadOntology(many);
  bgpReasoner.classify();
  // Prime BGP index
  const beforeOld = bgpReasoner.queryBgp({
    patterns: [{ subject: "m:old_0", predicate: RELATIONS.connected_to, object: "?o" }],
  });
  assert.equal(beforeOld.bindings.length, 1);

  bgpReasoner.applyDelta({
    assertions: [],
    retractions: [many[0]!],
  });
  const afterOld = bgpReasoner.queryBgp({
    patterns: [{ subject: "m:old_0", predicate: RELATIONS.connected_to, object: "?o" }],
  });
  assert.equal(afterOld.bindings.length, 0, "Tombstoned old fact at index 0 must not appear in BGP queries");
  const wildcardAfter = bgpReasoner.queryBgp({
    patterns: [{ subject: "?s", predicate: RELATIONS.connected_to, object: "?o" }],
  });
  assert.equal(wildcardAfter.bindings.length, 299);
});

test("Phase 1 & 2 scalability: tombstone compaction, snapshot persistence, CST fast-path, and reasoner accelerator hook", async () => {
  // 1. PackedSoAAxiomStore automatic compaction at >25% tombstones
  const soa = new PackedSoAAxiomStore();
  for (let i = 0; i < 1200; i++) {
    soa.insertPacked(1, `m:s_${i}`, RELATIONS.connected_to, `m:o_${i}`, 0, 0, "p-retract");
  }
  for (let i = 0; i < 500; i++) {
    soa.insertPacked(1, `m:keep_${i}`, RELATIONS.connected_to, `m:ko_${i}`, 0, 0, "p-keep");
  }
  const retracted = soa.retractPartition("p-retract");
  assert.equal(retracted, 1200);
  assert.equal(soa.tombstoneCount, 0, "PackedSoAAxiomStore must auto-compact when >1024 and >25% tombstoned");
  assert.equal(soa.count, 500);
  assert.equal(soa.queryBySubject(soa.intern("m:keep_0")).length, 1);

  // 2. compactBgpIndex reclaims dead entries cleanly
  const bgpIdx = {
    allFacts: [
      { s: "a", p: "p", o: "1" },
      { s: "b", p: "p", o: "2" },
    ],
    exactSet: new Set(["b\x00p\x002"]),
    bySubjPred: new Map([
      ["a\x00p", ["1"]],
      ["b\x00p", ["2"]],
    ]),
    byPredObj: new Map([
      ["p\x001", ["a"]],
      ["p\x002", ["b"]],
    ]),
    bySubjObj: new Map([
      ["a\x001", ["p"]],
      ["b\x002", ["p"]],
    ]),
    byPred: new Map([
      [
        "p",
        [
          { s: "a", o: "1" },
          { s: "b", o: "2" },
        ],
      ],
    ]),
    bySubj: new Map([
      ["a", [{ p: "p", o: "1" }]],
      ["b", [{ p: "p", o: "2" }]],
    ]),
    byObj: new Map([
      ["1", [{ s: "a", p: "p" }]],
      ["2", [{ s: "b", p: "p" }]],
    ]),
  };
  assert.equal(compactBgpIndex(bgpIdx), 1);
  assert.equal(bgpIdx.allFacts.length, 1);

  // 3. SnapshotStorageAdapter + deterministic workspace key
  const k1 = computeWorkspaceSnapshotKey(
    new Map([
      ["b.mo", "h2"],
      ["a.mo", "h1"],
    ]),
  );
  const k2 = computeWorkspaceSnapshotKey(
    new Map([
      ["a.mo", "h1"],
      ["b.mo", "h2"],
    ]),
  );
  assert.equal(k1, k2);
  const mem = createMemorySnapshotStorage();
  await mem.write("ws", new Uint8Array([1, 2, 3, 4]));
  assert.deepEqual(Array.from((await mem.read("ws")) ?? []), [1, 2, 3, 4]);
  await mem.delete("ws");
  assert.equal(await mem.read("ws"), null);

  // 4. Native CST enrichment fast-path bypasses regex scanning in O(1)
  const cstIdx: OntologySymbolIndex = {
    symbols: new Map([
      [
        1,
        {
          id: 1,
          name: "p1",
          kind: "Port",
          ruleName: "port_decl",
          namePath: "name",
          startOffset: 0,
          endOffset: 5,
          parentId: null,
          exports: [],
          inherits: [],
          metadata: {},
          fieldName: null,
        },
      ],
    ]),
    byName: new Map([["p1", [1]]]),
    childrenOf: new Map([[null, [1]]]),
  };
  const firstEntry = cstIdx.symbols.get(1);
  assert.ok(firstEntry);
  applyCstSemanticMetadata(firstEntry, { unit: "V", physicalDomain: "electrical", connectedTo: "p2" });
  assert.equal(isSymbolIndexCstEnriched(cstIdx), true);
  const bypassed = enrichSymbolIndexFromSource(cstIdx, "connect(p1, p3);", "modelica");
  assert.equal(bypassed, cstIdx, "CST-enriched SymbolIndex must bypass regex source enrichment");

  // 5. WasmOntologyReasoner accelerator hook + pureWasmReasoning toggle
  const r = new WasmOntologyReasoner();
  let accelCalled = false;
  r.setAccelerator(
    {
      name: "MockGpuAccel",
      computeTransitiveClosure: () => {
        accelCalled = true;
        return ["m:b", "m:c"];
      },
    },
    1,
  );
  r.loadOntology([
    { type: "ObjectPropertyAssertion", propertyIri: RELATIONS.connected_to, subjectIri: "m:a", objectIri: "m:b" },
    { type: "ObjectPropertyAssertion", propertyIri: RELATIONS.connected_to, subjectIri: "m:b", objectIri: "m:c" },
  ]);
  r.classify();
  const tc = r.getTransitiveClosure(RELATIONS.connected_to, "m:a");
  assert.equal(accelCalled, true);
  assert.deepEqual(tc.reachable, ["m:b", "m:c"]);
  r.setPureWasmReasoning(true);
  assert.equal(r.isPureWasmReasoning, true);
});
