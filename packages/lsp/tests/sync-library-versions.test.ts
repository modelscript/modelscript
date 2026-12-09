// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { TextDocument } from "vscode-languageserver-textdocument";
import { syncDocumentLibraryVersionsImpl, type StdlibLoaderHost } from "../src/services/stdlib-loader.js";
import { mountedLibraryMetadata } from "../src/utils/hierarchy-utils.js";
import type { LoaderContext } from "../src/vfs/library-loader.js";

describe("syncDocumentLibraryVersionsImpl regression", () => {
  afterEach(() => {
    mountedLibraryMetadata.delete("Modelica");
  });

  function createMockHost(doc: TextDocument, registryUrl = "") {
    let clearDiagramCalls = 0;
    let treeChangedCalls = 0;
    let validateCalls = 0;

    const loaderCtx = {
      sharedFs: { addFile() {}, addDir() {}, read: () => null },
      sharedContext: null,
      globalWorkspaceIndex: null,
      connectionState: { sendNotification() {} },
      logger: { log() {}, warn() {}, error() {} },
      registryUrl,
      serverDistBase: "http://127.0.0.1/lsp/server/dist",
    } as unknown as LoaderContext;

    const host = {
      getLoaderCtx: () => loaderCtx,
      setLoaderCtx: () => {},
      getServerDistBase: () => "http://127.0.0.1/lsp/server/dist",
      getProjectDependenciesRef: () => [{ name: "Modelica", version: "4.1.0" }],
      getValidationServiceRef: () => ({
        declaredDependencies: [{ name: "Modelica", version: "4.1.0" }],
        markDependencyLoaded() {},
        validateTextDocument: async () => {
          validateCalls++;
        },
      }),
      clearDiagramCache: () => {
        clearDiagramCalls++;
      },
      sendProjectTreeChanged: () => {
        treeChangedCalls++;
      },
      documents: {
        all: () => [doc],
      },
      loadingStdlibPromises: new Map(),
      connection: {
        console: { warn() {}, log() {}, info() {}, error() {} },
      },
    } as unknown as StdlibLoaderHost;

    return {
      host,
      counts: () => ({ clearDiagramCalls, treeChangedCalls, validateCalls }),
    };
  }

  it("does not re-validate or clear diagram cache when declared MSL version is already mounted", async () => {
    mountedLibraryMetadata.set("Modelica", { name: "Modelica", version: "4.1.0", language: "modelica" });
    const doc = TextDocument.create(
      "file:///embed_1/ElectroThermalServoDrive.mo",
      "modelica",
      1,
      `model ElectroThermalServoDrive\n  annotation(uses(Modelica(version="4.1.0")));\nend ElectroThermalServoDrive;`,
    );
    const { host, counts } = createMockHost(doc);

    await syncDocumentLibraryVersionsImpl(host, doc.uri, doc.getText());

    assert.deepEqual(counts(), { clearDiagramCalls: 0, treeChangedCalls: 0, validateCalls: 0 });
  });

  it("keeps bundled MSL 4.1.0 mounted without looping when remote lookups are disabled and doc uses 4.0.0", async () => {
    mountedLibraryMetadata.set("Modelica", { name: "Modelica", version: "4.1.0", language: "modelica" });
    const doc = TextDocument.create(
      "file:///embed_1/Servo.mo",
      "modelica",
      1,
      `model Servo\n  annotation(uses(Modelica(version="4.0.0")));\nend Servo;`,
    );
    const { host, counts } = createMockHost(doc, "");

    await syncDocumentLibraryVersionsImpl(host, doc.uri, doc.getText());

    assert.equal(mountedLibraryMetadata.get("Modelica")?.version, "4.1.0");
    assert.deepEqual(counts(), { clearDiagramCalls: 0, treeChangedCalls: 0, validateCalls: 0 });
  });
});
