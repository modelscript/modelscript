// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CSTTree, QueryDB, SymbolEntry } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TextDocuments } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
  DEFAULT_MAX_LAZY_LIB_TREES,
  DEFAULT_MAX_NON_OPEN_DOCUMENT_TREES,
  DocumentManager,
  LazyTreeMap,
  type CachedCstTree,
} from "../src/services/document-manager.js";
import { SysmlPolyglotOracleRunner } from "../src/services/sysml-polyglot-oracle-runner.js";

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

function makeDummyWrapper(): () => CSTTree {
  return () => ({ getText: () => null, getNode: () => null }) as unknown as CSTTree;
}

describe("DocumentManager.documentTrees LRU eviction", () => {
  it("caps non-open entries at 256 by default and evicts oldest closed entries", () => {
    const { docs } = createMockDocuments();
    const docMgr = new DocumentManager(docs, makeDummyWrapper());

    const totalInserted = DEFAULT_MAX_NON_OPEN_DOCUMENT_TREES + 5;
    for (let i = 0; i < totalInserted; i++) {
      docMgr.documentTrees.set(`file:///workspace/Closed_${i}.mo`, {
        text: `model Closed_${i} end Closed_${i};`,
        tree: null,
      });
    }

    assert.equal(docMgr.documentTrees.size, DEFAULT_MAX_NON_OPEN_DOCUMENT_TREES);
    for (let i = 0; i < 5; i++) {
      assert.equal(docMgr.documentTrees.has(`file:///workspace/Closed_${i}.mo`), false);
    }
    for (let i = 5; i < totalInserted; i++) {
      assert.equal(docMgr.documentTrees.has(`file:///workspace/Closed_${i}.mo`), true);
    }
  });

  it("never evicts open documents and refreshes LRU order on get() and set()", () => {
    const openUris = ["file:///workspace/Open_0.mo", "file:///workspace/Open_1.mo"];
    const openDocs = openUris.map((uri, idx) =>
      TextDocument.create(uri, "modelica", 1, `model Open_${idx} end Open_${idx};`),
    );
    const { docs, map } = createMockDocuments(openDocs);
    const docMgr = new DocumentManager(docs, makeDummyWrapper(), {
      maxNonOpenDocumentTrees: 3,
    });

    const deletedUris: string[] = [];
    const removedFromFacade: string[] = [];
    const makeTrackedTree = (uri: string): CachedCstTree =>
      ({
        rootNode: {
          type: "stored_definition",
          text: "",
          startIndex: 0,
          endIndex: 0,
          children: [],
        },
        facade: {
          removeDocument: (removedUri: string) => {
            removedFromFacade.push(removedUri);
          },
        },
        delete: () => {
          deletedUris.push(uri);
        },
      }) as unknown as CachedCstTree;

    // Insert open docs + 3 closed docs (A, B, C)
    for (const doc of openDocs) {
      docMgr.documentTrees.set(doc.uri, {
        text: doc.getText(),
        tree: makeTrackedTree(doc.uri),
      });
    }
    const closedA = "file:///workspace/Closed_A.mo";
    const closedB = "file:///workspace/Closed_B.mo";
    const closedC = "file:///workspace/Closed_C.mo";
    const closedD = "file:///workspace/Closed_D.mo";
    const closedE = "file:///workspace/Closed_E.mo";

    docMgr.documentTrees.set(closedA, { text: "A", tree: makeTrackedTree(closedA) });
    docMgr.documentTrees.set(closedB, { text: "B", tree: makeTrackedTree(closedB) });
    docMgr.documentTrees.set(closedC, { text: "C", tree: makeTrackedTree(closedC) });

    // 2 open + 3 closed == 5 total; no closed entries evicted yet
    assert.equal(docMgr.documentTrees.size, 5);

    // Touch closedA via get() and closedB via set(), making closedC the oldest non-open entry
    assert.ok(docMgr.documentTrees.get(closedA));
    docMgr.documentTrees.set(closedB, { text: "B_v2", tree: makeTrackedTree(`${closedB}#v2`) });

    // Insert closedD -> should evict closedC (oldest non-open), keeping open docs, A, B, D
    docMgr.documentTrees.set(closedD, { text: "D", tree: makeTrackedTree(closedD) });
    assert.equal(docMgr.documentTrees.has(closedC), false);
    assert.equal(docMgr.documentTrees.has(closedA), true);
    assert.equal(docMgr.documentTrees.has(closedB), true);
    assert.equal(docMgr.documentTrees.has(closedD), true);
    assert.equal(docMgr.documentTrees.has(openUris[0]!), true);
    assert.equal(docMgr.documentTrees.has(openUris[1]!), true);
    assert.deepEqual(deletedUris, [closedC]);
    assert.deepEqual(removedFromFacade, [closedC]);

    // Insert closedE -> should evict closedA (now oldest non-open)
    docMgr.documentTrees.set(closedE, { text: "E", tree: makeTrackedTree(closedE) });
    assert.equal(docMgr.documentTrees.has(closedA), false);
    assert.equal(docMgr.documentTrees.has(closedB), true);
    assert.equal(docMgr.documentTrees.has(closedD), true);
    assert.equal(docMgr.documentTrees.has(closedE), true);
    assert.equal(docMgr.documentTrees.has(openUris[0]!), true);
    assert.equal(docMgr.documentTrees.has(openUris[1]!), true);

    // Closing an open document makes it eligible for future LRU eviction
    map.delete(openUris[0]!);
    const closedF = "file:///workspace/Closed_F.mo";
    docMgr.documentTrees.set(closedF, { text: "F", tree: makeTrackedTree(closedF) });
    assert.equal(docMgr.documentTrees.has(openUris[0]!), false);
    assert.equal(docMgr.documentTrees.has(openUris[1]!), true);
  });

  it("does not dispose a shared tree when only an alias URI is evicted", () => {
    const { docs } = createMockDocuments();
    const docMgr = new DocumentManager(docs, makeDummyWrapper(), {
      maxNonOpenDocumentTrees: 2,
    });

    let deleteCalls = 0;
    const sharedTree = {
      rootNode: {
        type: "stored_definition",
        text: "model Shared end Shared;",
        startIndex: 0,
        endIndex: 24,
        children: [],
      },
      delete: () => {
        deleteCalls++;
      },
    } as unknown as CachedCstTree;

    // Store same tree under one-slash alias first, then three-slash canonical URI
    docMgr.documentTrees.set("file:/workspace/Shared.mo", { text: "S", tree: sharedTree });
    docMgr.documentTrees.set("file:///workspace/Shared.mo", { text: "S", tree: sharedTree });
    docMgr.documentTrees.set("file:///workspace/Other.mo", { text: "O", tree: null });

    // One-slash alias is evicted, but three-slash entry still holds sharedTree -> must not delete()
    assert.equal(docMgr.documentTrees.has("file:/workspace/Shared.mo"), false);
    assert.equal(docMgr.documentTrees.has("file:///workspace/Shared.mo"), true);
    assert.equal(deleteCalls, 0);
  });
});

describe("SysmlPolyglotOracleRunner cache LRU eviction", () => {
  it("caps cached reports at maxCacheEntries and refreshes LRU order on getCachedReport", async () => {
    const emptyQdb: QueryDB = {
      symbol: () => undefined,
      allEntries: () => [] as SymbolEntry[],
    } as unknown as QueryDB;

    const runner = new SysmlPolyglotOracleRunner({ maxCacheEntries: 3 });

    await runner.verifyDocument("file:///workspace/Doc1.sysml", emptyQdb);
    await runner.verifyDocument("file:///workspace/Doc2.sysml", emptyQdb);
    await runner.verifyDocument("file:///workspace/Doc3.sysml", emptyQdb);

    // Touch Doc1 so Doc2 becomes the oldest
    assert.ok(runner.getCachedReport("file:///workspace/Doc1.sysml"));

    await runner.verifyDocument("file:///workspace/Doc4.sysml", emptyQdb);

    assert.equal(runner.getCachedReport("file:///workspace/Doc2.sysml"), undefined);
    assert.ok(runner.getCachedReport("file:///workspace/Doc1.sysml"));
    assert.ok(runner.getCachedReport("file:///workspace/Doc3.sysml"));
    assert.ok(runner.getCachedReport("file:///workspace/Doc4.sysml"));
  });
});

describe("LazyTreeMap LRU eviction", () => {
  it("caps entries at 64 by default, refreshes LRU on get(), and calls facade/delete on eviction", () => {
    const defaultMap = new LazyTreeMap();
    for (let i = 0; i < DEFAULT_MAX_LAZY_LIB_TREES + 4; i++) {
      defaultMap.set(`file:///lib/M${i}.mo`, { text: `model M${i} end M${i};`, tree: null });
    }
    assert.equal(defaultMap.size, DEFAULT_MAX_LAZY_LIB_TREES);
    assert.equal(defaultMap.has("file:///lib/M0.mo"), false);
    assert.equal(defaultMap.has(`file:///lib/M${DEFAULT_MAX_LAZY_LIB_TREES + 3}.mo`), true);

    const bounded = new LazyTreeMap(2);
    const deleted: string[] = [];
    const removed: string[] = [];
    const makeTree = (uri: string): CachedCstTree =>
      ({
        rootNode: { type: "stored_definition", text: "", startIndex: 0, endIndex: 0, children: [] },
        facade: { removeDocument: (u: string) => removed.push(u) },
        delete: () => deleted.push(uri),
      }) as unknown as CachedCstTree;

    bounded.set("file:///lib/A.mo", { text: "A", tree: makeTree("file:///lib/A.mo") });
    bounded.set("file:///lib/B.mo", { text: "B", tree: makeTree("file:///lib/B.mo") });

    // Refresh A so B becomes oldest
    assert.ok(bounded.get("file:///lib/A.mo"));

    // Insert C -> evicts B and disposes its tree
    bounded.set("file:///lib/C.mo", { text: "C", tree: makeTree("file:///lib/C.mo") });
    assert.equal(bounded.has("file:///lib/B.mo"), false);
    assert.equal(bounded.has("file:///lib/A.mo"), true);
    assert.equal(bounded.has("file:///lib/C.mo"), true);
    assert.deepEqual(deleted, ["file:///lib/B.mo"]);
    assert.deepEqual(removed, ["file:///lib/B.mo"]);
  });

  it("does not dispose a shared tree in LazyTreeMap when an alias URI is evicted", () => {
    const bounded = new LazyTreeMap(2);
    let deleteCalls = 0;
    const sharedTree = {
      rootNode: { type: "stored_definition", text: "", startIndex: 0, endIndex: 0, children: [] },
      delete: () => {
        deleteCalls++;
      },
    } as unknown as CachedCstTree;

    bounded.set("file:/lib/Shared.mo", { text: "S", tree: sharedTree });
    bounded.set("file:///lib/Shared.mo", { text: "S", tree: sharedTree });
    bounded.set("file:///lib/Other.mo", { text: "O", tree: null });

    assert.equal(bounded.has("file:/lib/Shared.mo"), false);
    assert.equal(bounded.has("file:///lib/Shared.mo"), true);
    assert.equal(deleteCalls, 0);
  });
});
