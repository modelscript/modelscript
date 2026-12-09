// SPDX-License-Identifier: AGPL-3.0-or-later

import { registerPreloadedWasmParser } from "@modelscript/dsl/bindings";
import { UnifiedWorkspace, type CSTTree, type WorkspaceParser } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Connection, TextDocuments } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { cadComponentsCache, diagramPreviewSvgCache } from "../src/handlers/diagramHandler.js";
import { iconCache } from "../src/handlers/treeHandler.js";
import type { LSPBridge } from "../src/lsp-bridge.js";
import { globalLanguageRegistry, type LanguagePlugin } from "../src/registry/LanguageRegistry.js";
import { DiagramService } from "../src/services/diagram-service.js";
import { DocumentManager, type SharedCompilerContext } from "../src/services/document-manager.js";
import { ParserService, type ParserServiceParser } from "../src/services/parser-service.js";
import { ValidationService } from "../src/services/validation-service.js";
import { WorkspaceManager, type WorkspaceClassInstance } from "../src/services/workspace-manager.js";

function createMockConnection(): Connection {
  return {
    console: {
      info: () => {},
      warn: () => {},
      error: () => {},
      log: () => {},
    },
    sendNotification: () => {},
    sendDiagnostics: () => {},
    sendRequest: () => Promise.resolve(undefined),
  } as unknown as Connection;
}

function createMockDocuments(initial: TextDocument[] = []): {
  docs: TextDocuments<TextDocument>;
  map: Map<string, TextDocument>;
} {
  const map = new Map<string, TextDocument>();
  for (const d of initial) map.set(d.uri, d);
  const docs = {
    get: (uri: string) => map.get(uri),
    all: () => Array.from(map.values()),
  } as unknown as TextDocuments<TextDocument>;
  return { docs, map };
}

describe("LSP cache bounds, disposal, and PositionIndex caching", () => {
  it("ValidationService.disposeDocument cleans up documentLSPBridges and daeVerificationCache", () => {
    const conn = createMockConnection();
    const { docs } = createMockDocuments();
    const docMgr = new DocumentManager(
      docs,
      () => ({ getText: () => null, getNode: () => null }) as unknown as CSTTree,
    );
    const wsMgr = new WorkspaceManager(docMgr);
    const parserSvc = {} as unknown as ParserService;
    const valSvc = new ValidationService(conn, docMgr, wsMgr, parserSvc);

    const uri = "file:///workspace/TestModel.mo";
    const otherUri = "file:///workspace/OtherModel.mo";
    const dummyBridge = {} as unknown as LSPBridge;

    valSvc.documentLSPBridges.set(uri, dummyBridge);
    valSvc.documentLSPBridges.set(otherUri, dummyBridge);

    const internalDaeCache = (
      valSvc as unknown as { daeVerificationCache: Map<string, { fingerprint: string; record: unknown }> }
    ).daeVerificationCache;
    internalDaeCache.set(`${uri}#TestModel`, { fingerprint: "fp1", record: {} });
    internalDaeCache.set(`${otherUri}#OtherModel`, { fingerprint: "fp2", record: {} });

    valSvc.disposeDocument(uri);

    assert.equal(valSvc.documentLSPBridges.has(uri), false);
    assert.equal(valSvc.documentLSPBridges.has(otherUri), true);
    assert.equal(internalDaeCache.has(`${uri}#TestModel`), false);
    assert.equal(internalDaeCache.has(`${otherUri}#OtherModel`), true);
  });

  it("DiagramService manages diagramCache, wires invalidation without globalThis, deletes per-URI, and enforces max size", () => {
    const conn = createMockConnection();
    const { docs } = createMockDocuments();
    const docMgr = new DocumentManager(
      docs,
      () => ({ getText: () => null, getNode: () => null }) as unknown as CSTTree,
    );
    const wsMgr = new WorkspaceManager(docMgr);
    const valSvc = new ValidationService(conn, docMgr, wsMgr);
    const diagramSvc = new DiagramService(conn, docMgr, wsMgr, valSvc);

    const cache = diagramSvc.getDiagramCache();

    const uriA = "file:///workspace/A.mo";
    const uriB = "file:///workspace/B.mo";
    cache.set(`${uriA}|A|All`, { version: "v1", data: { nodes: [] } });
    cache.set(`pscad:${uriA}:Main`, { version: "v1", data: { nodes: [] } });
    cache.set(`${uriB}|B|All`, { version: "v1", data: { nodes: [] } });

    diagramSvc.deleteCacheForUri(uriA);
    assert.equal(cache.has(`${uriA}|A|All`), false);
    assert.equal(cache.has(`pscad:${uriA}:Main`), false);
    assert.equal(cache.has(`${uriB}|B|All`), true);

    // Clearing via DiagramService (or ValidationService dependency-load hook) clears the owned cache directly
    diagramSvc.clearCache();
    assert.equal(cache.size, 0);

    // Verify bounded cache insertion via private helper
    const setEntry = (
      diagramSvc as unknown as {
        setDiagramCacheEntry: (k: string, v: { version: string; data: null }) => void;
      }
    ).setDiagramCacheEntry.bind(diagramSvc);
    for (let i = 0; i < 250; i++) {
      setEntry(`file:///m${i}.mo|M${i}|All`, { version: "v1", data: null });
    }
    assert.equal(cache.size, 200);
    assert.equal(cache.has("file:///m0.mo|M0|All"), false);
    assert.equal(cache.has("file:///m249.mo|M249|All"), true);
  });

  it("WorkspaceManager.disposeDocument cleans up threadMetadataMap entries for closed URI", () => {
    const { docs } = createMockDocuments();
    const docMgr = new DocumentManager(
      docs,
      () => ({ getText: () => null, getNode: () => null }) as unknown as CSTTree,
    );
    const wsMgr = new WorkspaceManager(docMgr);

    const uri = "file:///workspace/Sys.sysml";
    const otherUri = "file:///workspace/Other.sysml";
    wsMgr.threadMetadataMap.set("slot1:Sys", {
      uri,
      elementName: "Sys",
      domain: "sysml2",
      slot: 1,
    });
    wsMgr.threadMetadataMap.set("slot2:Other", {
      uri: otherUri,
      elementName: "Other",
      domain: "sysml2",
      slot: 2,
    });

    wsMgr.disposeDocument(uri);

    assert.equal(wsMgr.threadMetadataMap.has("slot1:Sys"), false);
    assert.equal(wsMgr.threadMetadataMap.has("slot2:Other"), true);
  });

  it("DocumentManager.getLineIndexForDoc caches PositionIndex per document version and tree text", () => {
    const uri = "file:///workspace/Cached.mo";
    const docV1 = TextDocument.create(uri, "modelica", 1, "model A\n  Real x;\nend A;\n");
    const { docs, map } = createMockDocuments([docV1]);
    const docMgr = new DocumentManager(
      docs,
      () => ({ getText: () => null, getNode: () => null }) as unknown as CSTTree,
    );

    // Open document with a DocumentTreeEntry
    docMgr.documentTrees.set(uri, { text: docV1.getText(), tree: null });
    const idx1 = docMgr.getLineIndexForDoc(uri);
    const idx2 = docMgr.getLineIndexForDoc(uri);
    assert.ok(idx1 !== null);
    assert.strictEqual(idx1, idx2);

    // Updating document version invalidates cached PositionIndex
    const docV2 = TextDocument.create(uri, "modelica", 2, "model A\n  Real x;\n  Real y;\nend A;\n");
    map.set(uri, docV2);
    const idx3 = docMgr.getLineIndexForDoc(uri);
    assert.ok(idx3 !== null);
    assert.notStrictEqual(idx3, idx1);
    assert.strictEqual(docMgr.getLineIndexForDoc(uri), idx3);

    // Closed document falls back to documentTrees/lazyLibTrees and caches by text
    map.delete(uri);
    const closedIdx1 = docMgr.getLineIndexForDoc(uri);
    const closedIdx2 = docMgr.getLineIndexForDoc(uri);
    assert.ok(closedIdx1 !== null);
    assert.strictEqual(closedIdx1, closedIdx2);
  });

  it("Handler caches enforce size bounds", () => {
    cadComponentsCache.clear();
    for (let i = 0; i < 230; i++) {
      cadComponentsCache.set(`file:///cad${i}.mo`, { version: "v1", data: [] });
    }
    assert.equal(cadComponentsCache.size, 200);
    cadComponentsCache.clear();

    diagramPreviewSvgCache.clear();
    for (let i = 0; i < 280; i++) {
      diagramPreviewSvgCache.set(`k${i}`, { svg: "<svg/>", nodeCount: 1, edgeCount: 0 });
    }
    assert.equal(diagramPreviewSvgCache.size, 250);
    diagramPreviewSvgCache.clear();

    iconCache.clear();
    for (let i = 0; i < 16_450; i++) {
      iconCache.set(`Modelica.Pkg.C${i}`, "<svg/>");
    }
    assert.equal(iconCache.size, 16_384);
    iconCache.clear();
  });

  it("WorkspaceManager.disposeDocument cleans up URI variants and ${u}#... keys across instance and context maps", () => {
    const { docs } = createMockDocuments();
    const docMgr = new DocumentManager(
      docs,
      () => ({ getText: () => null, getNode: () => null }) as unknown as CSTTree,
    );
    const wsMgr = new WorkspaceManager(docMgr);

    const dummyInst = { name: "Foo" } as unknown as WorkspaceClassInstance;
    const dummyCtx = {} as unknown as SharedCompilerContext;

    const libUri = "modelscript-lib://global/Modelica/Foo.mo";
    const fileThreeSlash = "file:///Modelica/Foo.mo";
    const fileOneSlash = "file:/Modelica/Foo.mo";
    const keepUri = "file:///workspace/Keep.mo";

    wsMgr.workspaceInstances.set(libUri, [dummyInst]);
    wsMgr.workspaceInstances.set(`${fileThreeSlash}#Foo`, [dummyInst]);
    wsMgr.workspaceInstances.set(`${fileOneSlash}#Bar`, [dummyInst]);
    wsMgr.workspaceInstances.set(`${keepUri}#Keep`, [dummyInst]);

    wsMgr.documentInstances.set(fileThreeSlash, [dummyInst]);
    wsMgr.documentInstances.set(`${libUri}#Foo`, [dummyInst]);
    wsMgr.documentInstances.set(keepUri, [dummyInst]);

    wsMgr.documentContexts.set(fileOneSlash, dummyCtx);
    wsMgr.documentContexts.set(`${fileThreeSlash}#Sub`, dummyCtx);
    wsMgr.documentContexts.set(keepUri, dummyCtx);

    wsMgr.disposeDocument(libUri);

    assert.equal(wsMgr.workspaceInstances.has(libUri), false);
    assert.equal(wsMgr.workspaceInstances.has(`${fileThreeSlash}#Foo`), false);
    assert.equal(wsMgr.workspaceInstances.has(`${fileOneSlash}#Bar`), false);
    assert.equal(wsMgr.workspaceInstances.has(`${keepUri}#Keep`), true);

    assert.equal(wsMgr.documentInstances.has(fileThreeSlash), false);
    assert.equal(wsMgr.documentInstances.has(`${libUri}#Foo`), false);
    assert.equal(wsMgr.documentInstances.has(keepUri), true);

    assert.equal(wsMgr.documentContexts.has(fileOneSlash), false);
    assert.equal(wsMgr.documentContexts.has(`${fileThreeSlash}#Sub`), false);
    assert.equal(wsMgr.documentContexts.has(keepUri), true);
  });

  it("WorkspaceManager.evictInactiveLanguageContext preserves modelica and active languages while evicting inactive ones", () => {
    const activeDoc = TextDocument.create("file:///workspace/Circuit.vhdl", "vhdl", 1, "entity E is end;");
    const { docs } = createMockDocuments([activeDoc]);
    const docMgr = new DocumentManager(
      docs,
      () => ({ getText: () => null, getNode: () => null }) as unknown as CSTTree,
    );
    const wsMgr = new WorkspaceManager(docMgr);

    const mockIndex = { version: 1, fileCount: 1 };
    wsMgr.setWorkspaceIndex("modelica", mockIndex);
    wsMgr.setWorkspaceIndex("vhdl", mockIndex);
    wsMgr.setWorkspaceIndex("sysml2", mockIndex);

    const dummyPlugin: LanguagePlugin = {
      id: "sysml2",
      name: "SysML2",
      extensions: [".sysml"],
      workspaceIndex: mockIndex,
    };
    globalLanguageRegistry.register(dummyPlugin);
    try {
      // Modelica must never be evicted
      wsMgr.evictInactiveLanguageContext("modelica");
      assert.ok(wsMgr.allWorkspaceIndices.has("modelica"));

      // Active open document language (vhdl) must not be evicted
      wsMgr.evictInactiveLanguageContext("vhdl");
      assert.ok(wsMgr.allWorkspaceIndices.has("vhdl"));

      // Inactive language (sysml2 / sysml) is evicted and writable plugin.workspaceIndex is cleared
      wsMgr.evictInactiveLanguageContext("sysml2");
      assert.equal(wsMgr.allWorkspaceIndices.has("sysml2"), false);
      assert.equal(wsMgr.allWorkspaceIndices.has("sysml"), false);
      assert.equal(dummyPlugin.workspaceIndex, undefined);
    } finally {
      void globalLanguageRegistry.unregister("sysml2");
    }
  });
});

describe("ParserService.evictUnusedParsersIfNeeded", () => {
  const registeredTestParsers: Array<{ ext: string; parser: ParserServiceParser }> = [];
  const registeredTestPluginIds: string[] = [];

  afterEach(async () => {
    for (const { ext, parser } of registeredTestParsers.splice(0)) {
      UnifiedWorkspace.unregisterGlobalParserInstance(parser);
      void ext;
    }
    for (const id of registeredTestPluginIds.splice(0)) {
      registerPreloadedWasmParser(id, null, null);
      await globalLanguageRegistry.unregister(id);
    }
  });

  it("evicts oldest inactive parsers from globalThis.__msWasmParsers, __msWasmFacades, and UnifiedWorkspace", () => {
    const conn = createMockConnection();
    const activeDoc = TextDocument.create("file:///workspace/Active.mo", "modelica", 1, "model Active end Active;");
    const { docs } = createMockDocuments([activeDoc]);
    const docMgr = new DocumentManager(
      docs,
      () => ({ getText: () => null, getNode: () => null }) as unknown as CSTTree,
    );
    const wsMgr = new WorkspaceManager(docMgr);
    const parserSvc = new ParserService(conn, docMgr, wsMgr, docs);
    (parserSvc as unknown as { lazyLoadParsers: boolean }).lazyLoadParsers = true;
    parserSvc.setMaxCachedLanguages(2);

    const makeMockParser = (id: string): { parser: ParserServiceParser; facade: Record<string, unknown> } => {
      const parser: ParserServiceParser = { parse: () => null };
      const facade = { id };
      return { parser, facade };
    };

    const sysmlHandles = makeMockParser("sysml2");
    const vhdlHandles = makeMockParser("vhdl");
    const modelicaHandles = makeMockParser("modelica");

    const sysmlPlugin: LanguagePlugin = { id: "sysml2", name: "SysML2", extensions: [".sysml"] };
    const vhdlPlugin: LanguagePlugin = { id: "vhdl", name: "VHDL", extensions: [".vhd"] };
    globalLanguageRegistry.register(sysmlPlugin);
    globalLanguageRegistry.register(vhdlPlugin);
    registeredTestPluginIds.push("sysml2", "sysml", "vhdl", "modelica");

    wsMgr.setWorkspaceIndex("sysml2", { version: 1 });
    wsMgr.setWorkspaceIndex("vhdl", { version: 1 });
    wsMgr.setWorkspaceIndex("modelica", { version: 1 });

    // Register parsers in LRU order: sysml2 (oldest), vhdl, modelica (active)
    parserSvc.registerParser("sysml2", sysmlHandles.parser, sysmlHandles.facade as never);
    wsMgr.unifiedWorkspace.registerParser(".sysml", sysmlHandles.parser as unknown as WorkspaceParser);
    registeredTestParsers.push({ ext: ".sysml", parser: sysmlHandles.parser });

    parserSvc.registerParser("vhdl", vhdlHandles.parser, vhdlHandles.facade as never);
    wsMgr.unifiedWorkspace.registerParser(".vhd", vhdlHandles.parser as unknown as WorkspaceParser);
    registeredTestParsers.push({ ext: ".vhd", parser: vhdlHandles.parser });

    parserSvc.registerParser("modelica", modelicaHandles.parser, modelicaHandles.facade as never);
    wsMgr.unifiedWorkspace.registerParser(".mo", modelicaHandles.parser as unknown as WorkspaceParser);
    registeredTestParsers.push({ ext: ".mo", parser: modelicaHandles.parser });

    // Trigger browser eviction path explicitly in Node test
    (parserSvc as unknown as { evictUnusedParsersIfNeeded: (force?: boolean) => void }).evictUnusedParsersIfNeeded(
      true,
    );

    const g = globalThis as Record<string, unknown>;
    const wasmParsers = g["__msWasmParsers"] as Map<string, unknown> | undefined;
    const wasmFacades = g["__msWasmFacades"] as Map<string, unknown> | undefined;

    // sysml2 (oldest inactive) was evicted along with its "sysml" alias
    assert.equal(wasmParsers?.has("sysml2"), false);
    assert.equal(wasmParsers?.has("sysml"), false);
    assert.equal(wasmFacades?.has("sysml2"), false);
    assert.equal(wasmFacades?.has("sysml"), false);
    assert.equal(wsMgr.unifiedWorkspace.getParser(".sysml"), undefined);
    assert.equal(UnifiedWorkspace.getGlobalParser(".sysml"), undefined);
    assert.equal(wsMgr.allWorkspaceIndices.has("sysml2"), false);
    assert.equal(wsMgr.allWorkspaceIndices.has("sysml"), false);

    // vhdl and active modelica remain within maxCachedLanguages = 2
    assert.equal(wasmParsers?.has("vhdl"), true);
    assert.equal(wasmParsers?.has("modelica"), true);
    assert.ok(wsMgr.unifiedWorkspace.getParser(".vhd"));
    assert.ok(wsMgr.unifiedWorkspace.getParser(".mo"));
  });
});
