// SPDX-License-Identifier: AGPL-3.0-or-later

import { createMemorySnapshotStorage, type OWL2AxiomDelta } from "@modelscript/ontology";
import { ThreadDomain } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CodeActionKind, DiagnosticSeverity } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerWorkspaceFeaturesProvider } from "../src/providers/workspaceFeaturesProvider.js";
import { ReasonerService } from "../src/services/reasoner-service.js";
import { createInMemoryReasonerWorker } from "../src/services/reasoner-worker.js";
import { ValidationService } from "../src/services/validation-service.js";
import { WorkspaceManager } from "../src/services/workspace-manager.js";

function createMockConnection() {
  const sentDiagnostics: { uri: string; diagnostics: any[] }[] = [];
  return {
    sentDiagnostics,
    connection: {
      console: { log: () => {}, error: () => {}, warn: () => {}, info: () => {} },
      sendDiagnostics: (params: { uri: string; diagnostics: any[] }) => {
        sentDiagnostics.push(params);
      },
      sendNotification: () => {},
    } as any,
  };
}

describe("Cross-Language Semantic Integration (Hypergraph Bridge, SWRL, SHACL, MUS & Authority QuickFixes)", () => {
  it("projects hypergraph alignment into OWL2, detects BFO M4102 conflict with proof chain, and prefers non-authoritative quick fixes", async () => {
    const sysmlUri = "file:///workspace/pump.sysml";
    const modelicaUri = "file:///workspace/pump.mo";

    const sysmlDoc = TextDocument.create(sysmlUri, "sysml2", 1, "action def ActuatePump {\n}\n");
    const modelicaDoc = TextDocument.create(modelicaUri, "modelica", 1, "model ActuatePump\nend ActuatePump;\n");

    const { connection } = createMockConnection();
    const docManager: any = {
      documents: new Map([
        [sysmlUri, sysmlDoc],
        [modelicaUri, modelicaDoc],
      ]),
      documentTrees: new Map(),
      lazyLibTrees: new Map(),
    };

    const workspaceManager = new WorkspaceManager(docManager);

    const sysmlFileIdx: any = {
      symbols: new Map([
        [
          1,
          {
            id: 1,
            kind: "Action",
            name: "ActuatePump",
            ruleName: "action_definition",
            namePath: "name",
            startOffset: 11,
            endOffset: 22,
            parentId: null,
            exports: [],
            inherits: [],
            metadata: { defKind: "action" },
            fieldName: null,
            resourceId: sysmlUri,
          },
        ],
      ]),
      byName: new Map([["ActuatePump", [1]]]),
      childrenOf: new Map([[null, [1]]]),
    };

    const moFileIdx: any = {
      symbols: new Map([
        [
          2,
          {
            id: 2,
            kind: "Class",
            name: "ActuatePump",
            ruleName: "class_definition",
            namePath: "name",
            startOffset: 6,
            endOffset: 17,
            parentId: null,
            exports: [],
            inherits: [],
            metadata: { classKind: "model" },
            fieldName: null,
            resourceId: modelicaUri,
          },
        ],
      ]),
      byName: new Map([["ActuatePump", [2]]]),
      childrenOf: new Map([[null, [2]]]),
    };

    workspaceManager.setWorkspaceIndex("sysml2", {
      version: 1,
      getFileIndex: (u: string) => (u === sysmlUri ? sysmlFileIdx : undefined),
    } as any);
    workspaceManager.setWorkspaceIndex("modelica", {
      version: 1,
      getFileIndex: (u: string) => (u === modelicaUri ? moFileIdx : undefined),
    } as any);

    const mergedIndex: any = {
      symbols: new Map([...sysmlFileIdx.symbols.entries(), ...moFileIdx.symbols.entries()]),
      byName: new Map([["ActuatePump", [1, 2]]]),
      childrenOf: new Map([[null, [1, 2]]]),
    };
    (workspaceManager.unifiedWorkspace as any).getIndex = () => mergedIndex;

    // Bind cross-language correspondence in DigitalThreadHypergraph
    const slot = workspaceManager.bindThreadSlot(42, ThreadDomain.SysML2, 1, {
      name: "ActuatePump",
      uri: sysmlUri,
      line: 1,
      column: 12,
      domain: "sysml2",
    });
    workspaceManager.bindThreadSlot(42, ThreadDomain.Modelica, 2, {
      name: "ActuatePump",
      uri: modelicaUri,
      line: 1,
      column: 7,
      domain: "modelica",
    });
    assert.ok(slot >= 0);

    const validationService = new ValidationService(connection, docManager, workspaceManager, {
      getParser: () => null,
      isParserReady: () => false,
      getSharedCstTreeWrapper: () => null,
    } as any);

    await validationService.reasonerService.initialize();

    const sysmlDiags: any[] = [];
    (validationService as any).postValidatePolyglotReasoner(sysmlUri, "sysml2", sysmlDiags);

    const moDiags: any[] = [];
    (validationService as any).postValidatePolyglotReasoner(modelicaUri, "modelica", moDiags);

    const conflictDiag = moDiags.find((d) => d.code === "M4102" || d.code === "M4101");
    assert.ok(conflictDiag, "Modelica file should receive cross-language BFO contradiction diagnostic");
    assert.equal(conflictDiag.code, "M4102", "Continuant vs Occurrent conflict should use BFO code M4102");
    assert.ok(
      conflictDiag.message.includes("Proof chain:"),
      `Expected MUS proof chain in diagnostic message, got: ${conflictDiag.message}`,
    );
    assert.equal(
      conflictDiag.data?.authoritativeLang,
      "sysml2",
      "SysML v2 should outrank Modelica in default language authority order",
    );

    // Verify workspaceManager.coordinator's OntologyTheoryOracle was auto-synced
    const coordSat = workspaceManager.coordinator.checkSat();
    assert.equal(coordSat.isSat, false, "Auto-synced OntologyTheoryOracle in coordinator must detect the conflict");

    // Verify configurable languageAuthorityOrder overrides authority ranking
    validationService.diagnosticsConfig.languageAuthorityOrder = ["modelica", "sysml2"];
    const moDiagsFlipped: any[] = [];
    (validationService as any).postValidatePolyglotReasoner(modelicaUri, "modelica", moDiagsFlipped);
    const flippedDiag = moDiagsFlipped.find((d) => d.code === "M4102");
    assert.equal(flippedDiag?.data?.authoritativeLang, "modelica", "Custom languageAuthorityOrder must flip authority");
    validationService.diagnosticsConfig.languageAuthorityOrder = undefined;

    // Verify authority-aware quick-fix preference: preferred in Modelica (non-authoritative), not preferred in SysML v2
    let codeActionHandler: any = null;
    const qaConnection: any = {
      onCodeAction: (handler: any) => {
        codeActionHandler = handler;
      },
      onRenameRequest: () => {},
      onPrepareRename: () => {},
      onReferences: () => {},
      onWorkspaceSymbol: () => {},
    };
    const docsMap = new Map([
      [sysmlUri, sysmlDoc],
      [modelicaUri, modelicaDoc],
    ]);
    registerWorkspaceFeaturesProvider(
      qaConnection,
      docsMap as any,
      new Map(),
      () => {},
      () => null,
      () => null,
    );

    const moActions = await codeActionHandler({
      textDocument: { uri: modelicaUri },
      range: conflictDiag.range,
      context: { diagnostics: [conflictDiag] },
    });
    const moFix = moActions.find(
      (a: any) => a.kind === CodeActionKind.QuickFix && a.title.includes("aligns with authoritative SYSML2"),
    );
    assert.ok(moFix, "Modelica quick fix should explain alignment with authoritative SYSML2");
    assert.equal(moFix.isPreferred, true, "Non-authoritative file quick fix should be marked isPreferred");

    const splitTwinRepair = moActions.find(
      (a: any) => a.kind === CodeActionKind.QuickFix && a.title.includes("Split @twin alignment"),
    );
    assert.ok(splitTwinRepair, "MCS repair synthesizer should offer constructive Split @twin QuickFix");

    const sysmlConflictDiag = sysmlDiags.find((d) => d.code === "M4102") ?? conflictDiag;
    const sysmlActions = await codeActionHandler({
      textDocument: { uri: sysmlUri },
      range: sysmlConflictDiag.range,
      context: { diagnostics: [sysmlConflictDiag] },
    });
    const sysmlFix = sysmlActions.find(
      (a: any) => a.kind === CodeActionKind.QuickFix && a.title.includes("authoritative source"),
    );
    assert.ok(sysmlFix, "SysML v2 quick fix should note that it is the authoritative source");
    assert.equal(sysmlFix.isPreferred, false, "Authoritative source quick fix should not be marked isPreferred");
  });

  it("detects cross-language incompatible physical port connections via SWRL and emits SHACL M4103 hints", async () => {
    const sysmlUri = "file:///workspace/req_and_port.sysml";
    const sysmlDoc = TextDocument.create(sysmlUri, "sysml2", 1, "requirement req1;\nport pElec;\nport pHyd;\n");

    const { connection } = createMockConnection();
    const docManager: any = {
      documents: new Map([[sysmlUri, sysmlDoc]]),
      documentTrees: new Map(),
      lazyLibTrees: new Map(),
    };
    const workspaceManager = new WorkspaceManager(docManager);

    const sysmlFileIdx: any = {
      symbols: new Map([
        [
          1,
          {
            id: 1,
            kind: "Requirement",
            name: "req1",
            ruleName: "requirement_usage",
            namePath: "name",
            startOffset: 12,
            endOffset: 16,
            parentId: null,
            exports: [],
            inherits: [],
            metadata: { defKind: "requirement" },
            fieldName: null,
            resourceId: sysmlUri,
          },
        ],
        [
          2,
          {
            id: 2,
            kind: "Port",
            name: "pElec",
            ruleName: "port_usage",
            namePath: "name",
            startOffset: 23,
            endOffset: 28,
            parentId: null,
            exports: [],
            inherits: [],
            metadata: { isPort: true, physicalDomain: "electrical", connectedTo: "pHyd" },
            fieldName: null,
            resourceId: sysmlUri,
          },
        ],
        [
          3,
          {
            id: 3,
            kind: "Port",
            name: "pHyd",
            ruleName: "port_usage",
            namePath: "name",
            startOffset: 35,
            endOffset: 39,
            parentId: null,
            exports: [],
            inherits: [],
            metadata: { isPort: true, physicalDomain: "hydraulic" },
            fieldName: null,
            resourceId: sysmlUri,
          },
        ],
      ]),
      byName: new Map([
        ["req1", [1]],
        ["pElec", [2]],
        ["pHyd", [3]],
      ]),
      childrenOf: new Map([[null, [1, 2, 3]]]),
    };

    workspaceManager.setWorkspaceIndex("sysml2", {
      version: 1,
      getFileIndex: (u: string) => (u === sysmlUri ? sysmlFileIdx : undefined),
    } as any);
    (workspaceManager.unifiedWorkspace as any).getIndex = () => sysmlFileIdx;

    const validationService = new ValidationService(connection, docManager, workspaceManager, {
      getParser: () => null,
      isParserReady: () => false,
      getSharedCstTreeWrapper: () => null,
    } as any);
    await validationService.reasonerService.initialize();

    const diags: any[] = [];
    (validationService as any).postValidatePolyglotReasoner(sysmlUri, "sysml2", diags);

    const portConflict = diags.find((d) => d.code === "M4101" || d.code === "M4102");
    assert.ok(portConflict, "Connecting electrical port to hydraulic port must produce an ontological contradiction");

    const shaclHint = diags.find((d) => d.code === "M4103");
    assert.ok(shaclHint, "Unsatisfied requirement must emit non-blocking M4103 SHACL completeness diagnostic");
    assert.equal(shaclHint.severity, DiagnosticSeverity.Information);

    // Verify shaclProfile: "off" suppresses M4103 hints
    validationService.diagnosticsConfig.shaclProfile = "off";
    const diagsNoShacl: any[] = [];
    (validationService as any).postValidatePolyglotReasoner(sysmlUri, "sysml2", diagsNoShacl);
    assert.equal(
      diagsNoShacl.some((d) => d.code === "M4103"),
      false,
      "shaclProfile: 'off' must suppress M4103 SHACL hints",
    );
  });

  it("scopes ReasonerService.validateEngineeringShacl to focusNodes", async () => {
    const { connection } = createMockConnection();
    const docManager: any = {
      documents: new Map(),
      documentTrees: new Map(),
      lazyLibTrees: new Map(),
    };
    const workspaceManager = new WorkspaceManager(docManager);
    const reasonerService = new ReasonerService(connection, workspaceManager);
    await reasonerService.initialize();

    const store = workspaceManager.unifiedWorkspace.owl2Store;
    const delta = store.setAxioms("sysml2:file:///workspace/reqs.sysml", [
      { type: "IndividualDeclaration", iri: "sysml2:reqA", sourceLang: "sysml2" },
      {
        type: "ClassAssertion",
        individualIri: "sysml2:reqA",
        classIri: "iof:RequirementSpecification",
        sourceLang: "sysml2",
      },
      { type: "IndividualDeclaration", iri: "sysml2:reqB", sourceLang: "sysml2" },
      {
        type: "ClassAssertion",
        individualIri: "sysml2:reqB",
        classIri: "iof:RequirementSpecification",
        sourceLang: "sysml2",
      },
    ]);
    reasonerService.updateAndReason(new Map([["sysml2", 1]]), delta);

    let receivedFocusNodes: ReadonlySet<string> | undefined;
    const origValidateShacl = reasonerService.reasoner.validateShacl.bind(reasonerService.reasoner) as (
      shapes: any,
      focusNodes?: ReadonlySet<string>,
    ) => any;
    (reasonerService.reasoner as any).validateShacl = (shapes: any, focusNodes?: ReadonlySet<string>) => {
      receivedFocusNodes = focusNodes;
      return origValidateShacl(shapes, focusNodes);
    };

    const allViolations = reasonerService.validateEngineeringShacl("advisory");
    assert.ok(allViolations.some((v) => v.focusNode === "sysml2:reqA"));
    assert.ok(allViolations.some((v) => v.focusNode === "sysml2:reqB"));

    const focusNodes = new Set<string>(["sysml2:reqA"]);
    const scopedViolations = reasonerService.validateEngineeringShacl("advisory", focusNodes);
    assert.equal(receivedFocusNodes, focusNodes, "focusNodes must be forwarded to reasoner.validateShacl");
    assert.ok(scopedViolations.length > 0, "Scoped focusNode should still report its SHACL violation");
    assert.ok(
      scopedViolations.every((v) => v.focusNode === "sysml2:reqA"),
      "validateEngineeringShacl with focusNodes must exclude violations for other nodes",
    );

    const emptyScopeViolations = reasonerService.validateEngineeringShacl("advisory", new Set(["sysml2:unrelated"]));
    assert.deepEqual(emptyScopeViolations, []);
    reasonerService.ontologyBuilder.dispose();
  });

  it("syncToTheoryOracle performs delta-only updates on subsequent syncs and skips empty deltas", async () => {
    const { connection } = createMockConnection();
    const docManager: any = {
      documents: new Map(),
      documentTrees: new Map(),
      lazyLibTrees: new Map(),
    };
    const workspaceManager = new WorkspaceManager(docManager);
    const reasonerService = new ReasonerService(connection, workspaceManager);
    await reasonerService.initialize();

    const syncCalls: number[] = [];
    const retractCalls: number[][] = [];
    const deltaCalls: { assertions: number; retractions: number }[] = [];

    const mockOracle: any = {
      syncAxioms: (axioms: readonly unknown[]) => {
        syncCalls.push(axioms.length);
        return [101, 102];
      },
      retractSyncedAxioms: (ids: number[]) => {
        retractCalls.push([...ids]);
      },
      applyAxiomDelta: (delta: OWL2AxiomDelta) => {
        deltaCalls.push({ assertions: delta.assertions.length, retractions: delta.retractions.length });
        return { assertedIds: [201], retractedIds: [101] };
      },
    };
    const sink: any = { assertLiteral: () => 0, retractLiteral: () => {} };

    // 1st sync seeds the oracle via syncAxioms
    const initialIds = reasonerService.syncToTheoryOracle(mockOracle, sink);
    assert.deepEqual(initialIds, [101, 102]);
    assert.equal(syncCalls.length, 1);
    assert.equal(retractCalls.length, 0);
    assert.equal(deltaCalls.length, 0);

    // Empty delta on already-seeded oracle is a complete no-op
    const emptyIds = reasonerService.syncToTheoryOracle(mockOracle, sink, { assertions: [], retractions: [] });
    assert.deepEqual(emptyIds, []);
    assert.equal(syncCalls.length, 1);
    assert.equal(retractCalls.length, 0);
    assert.equal(deltaCalls.length, 0);

    // Non-empty delta applies incrementally without retracting untouched workspace axioms
    const delta: OWL2AxiomDelta = {
      assertions: [{ type: "ClassDeclaration", iri: "sysml2:NewPart", sourceLang: "sysml2" }],
      retractions: [{ type: "ClassDeclaration", iri: "sysml2:OldPart", sourceLang: "sysml2" }],
    };
    const updatedIds = reasonerService.syncToTheoryOracle(mockOracle, sink, delta);
    assert.deepEqual(updatedIds, [201]);
    assert.equal(syncCalls.length, 1, "Incremental sync must not re-run full syncAxioms");
    assert.equal(retractCalls.length, 0, "Incremental sync must not retract untouched workspace axioms");
    assert.deepEqual(deltaCalls, [{ assertions: 1, retractions: 1 }]);
    reasonerService.ontologyBuilder.dispose();
  });

  it("updateAndReason avoids duplicate ontologyBuilder scheduling and skips classify when isClassified stays true", async () => {
    const { connection } = createMockConnection();
    const docManager: any = {
      documents: new Map(),
      documentTrees: new Map(),
      lazyLibTrees: new Map(),
    };
    const workspaceManager = new WorkspaceManager(docManager);
    const reasonerService = new ReasonerService(connection, workspaceManager);
    await reasonerService.initialize();

    let builderApplyDeltaCalls = 0;
    reasonerService.ontologyBuilder.applyDelta = () => {
      builderApplyDeltaCalls += 1;
    };

    let reasonerApplyDeltaCalls = 0;
    let classifyCalls = 0;
    let simulatedIsClassified = true;

    reasonerService.reasoner.applyDelta = () => {
      reasonerApplyDeltaCalls += 1;
    };
    reasonerService.reasoner.classify = () => {
      classifyCalls += 1;
      simulatedIsClassified = true;
    };
    Object.defineProperty(reasonerService.reasoner, "isClassified", {
      configurable: true,
      get: () => simulatedIsClassified,
    });

    const delta1: OWL2AxiomDelta = {
      assertions: [{ type: "ClassDeclaration", iri: "sysml2:Pump", sourceLang: "sysml2" }],
      retractions: [],
    };
    reasonerService.updateAndReason(new Map([["sysml2", 1]]), delta1);
    assert.equal(reasonerApplyDeltaCalls, 1);
    assert.equal(builderApplyDeltaCalls, 0, "updateAndReason must not schedule duplicate ontologyBuilder.applyDelta");
    assert.equal(classifyCalls, 0, "classify() must be skipped when reasoner.isClassified remains true");

    // When incremental update invalidates classification, classify() runs once
    simulatedIsClassified = false;
    const delta2: OWL2AxiomDelta = {
      assertions: [{ type: "ClassDeclaration", iri: "sysml2:Valve", sourceLang: "sysml2" }],
      retractions: [],
    };
    reasonerService.updateAndReason(new Map([["sysml2", 2]]), delta2);
    assert.equal(reasonerApplyDeltaCalls, 2);
    assert.equal(builderApplyDeltaCalls, 0);
    assert.equal(classifyCalls, 1, "classify() must run when reasoner.isClassified is false");
    reasonerService.dispose();
  });

  it("TieredReasonerScheduler cancels stale revisions and AsyncReasonerWorkerBridge packs zero-copy deltas", async () => {
    const { connection } = createMockConnection();
    const docManager: any = {
      documents: new Map(),
      documentTrees: new Map(),
      lazyLibTrees: new Map(),
    };
    const workspaceManager = new WorkspaceManager(docManager);
    const reasonerService = new ReasonerService(connection, workspaceManager);
    await reasonerService.initialize();

    const uri = "file:///workspace/tiered_test.sysml";
    const rev1 = reasonerService.bumpDocumentRevision(uri);
    const rev2 = reasonerService.bumpDocumentRevision(uri);
    assert.equal(reasonerService.isDocumentStale(uri, rev1), true);
    assert.equal(reasonerService.isDocumentStale(uri, rev2), false);

    let executed = 0;
    const staleRes = await reasonerService.workerBridge.dispatchDelta(
      uri,
      rev1,
      { assertions: [], retractions: [] },
      () => {
        executed += 1;
        return "stale";
      },
    );
    assert.equal(staleRes, null);
    assert.equal(executed, 0, "Stale revision must abort before executing fallback");

    const delta: OWL2AxiomDelta = {
      assertions: [{ type: "ClassDeclaration", iri: "sysml2:Motor", sourceLang: "sysml2" }],
      retractions: [],
    };
    const packed = reasonerService.workerBridge.encodeDeltaToPackedBuffer(delta);
    assert.equal(packed.buffer[0], 1);
    assert.equal(packed.buffer[1], 0);
    assert.ok(packed.stringTable.includes("sysml2:Motor"));

    const activeRes = await reasonerService.workerBridge.dispatchDelta(uri, rev2, delta, () => {
      executed += 1;
      return "fresh";
    });
    assert.equal(activeRes, "fresh");
    assert.equal(executed, 1);

    // End-to-end concrete in-memory worker RPC roundtrip with packed buffer decode
    const worker = createInMemoryReasonerWorker();
    reasonerService.workerBridge.setWorker(worker);
    const rev3 = reasonerService.bumpDocumentRevision(uri);
    const workerDelta: OWL2AxiomDelta = {
      assertions: [
        { type: "IndividualDeclaration", iri: "modelica:pA", sourceLang: "modelica" },
        {
          type: "ClassAssertion",
          individualIri: "modelica:pA",
          classIri: "iof:ElectricalPort",
          sourceLang: "modelica",
        },
        { type: "IndividualDeclaration", iri: "sysml2:pB", sourceLang: "sysml2" },
        { type: "ClassAssertion", individualIri: "sysml2:pB", classIri: "iof:HydraulicPort", sourceLang: "sysml2" },
        {
          type: "ObjectPropertyAssertion",
          propertyIri: "iof:connected_to",
          subjectIri: "modelica:pA",
          objectIri: "sysml2:pB",
          sourceLang: "digital-thread",
        },
      ],
      retractions: [],
    };
    const workerResult = await reasonerService.workerBridge.dispatchDelta<{
      isConsistent: boolean;
      axiomCount: number;
    }>(uri, rev3, workerDelta, () => ({ isConsistent: true, axiomCount: 0 }));
    assert.ok(workerResult);
    assert.equal(
      workerResult.isConsistent,
      false,
      "Worker decoding packed delta must detect BFO/SWRL ElectricalPort vs HydraulicPort conflict",
    );
    assert.ok(workerResult.axiomCount > 0);

    // Verify attachBackgroundWorker + attachSnapshotStorage warm-start persistence roundtrip
    assert.equal(reasonerService.attachBackgroundWorker(createInMemoryReasonerWorker()), true);
    const snapStorage = createMemorySnapshotStorage();
    reasonerService.attachSnapshotStorage(snapStorage, "test-ws");
    reasonerService.scheduleWarmStartSnapshotSave("hash-v1", 0);
    await new Promise((r) => setTimeout(r, 20));
    const restoredHit = await reasonerService.tryRestoreWarmStartSnapshot("hash-v1");
    const restoredMiss = await reasonerService.tryRestoreWarmStartSnapshot("hash-v2");
    assert.equal(restoredHit, true, "Matching workspaceHash must hydrate from snapshot storage");
    assert.equal(restoredMiss, false, "Mismatched workspaceHash must reject stale snapshot");
    reasonerService.dispose();
  });
});
