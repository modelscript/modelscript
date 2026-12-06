// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as vscode from "vscode";
import { applyIfcEditorWriteback, buildIfcEditorPayload, IfcEditorProvider } from "../src/ifc-editor-provider.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SIMPLE_BUILDING_PATH = path.resolve(__dirname, "../../../languages/ifc/examples/simple-building.ifc");
const NONCOMPLIANT_CLASH_PATH = path.resolve(__dirname, "../../../languages/ifc/examples/noncompliant-clash.ifc");

function createMockDocument(uri: vscode.Uri, initialText: string) {
  let text = initialText;
  const computePos = (offset: number): vscode.Position => {
    const clamped = Math.max(0, Math.min(offset, text.length));
    const slice = text.slice(0, clamped);
    const lines = slice.split("\n");
    const line = lines.length - 1;
    const char = lines[line]?.length ?? 0;
    return new vscode.Position(line, char);
  };
  return {
    uri,
    languageId: "ifc",
    getText: () => text,
    setText: (next: string) => {
      text = next;
    },
    positionAt: computePos,
  };
}

function patchWorkspaceProp<K extends keyof typeof vscode.workspace>(
  key: K,
  value: (typeof vscode.workspace)[K],
): () => void {
  const original = vscode.workspace[key];
  Object.defineProperty(vscode.workspace, key, {
    value,
    configurable: true,
    writable: true,
  });
  return () => {
    Object.defineProperty(vscode.workspace, key, {
      value: original,
      configurable: true,
      writable: true,
    });
  };
}

describe("IfcEditorProvider + IFC Writeback & Payload Pipeline", () => {
  const restorers: Array<() => void> = [];

  afterEach(() => {
    while (restorers.length > 0) {
      restorers.pop()?.();
    }
  });

  it("declares modelscript.ifcEditor viewType", () => {
    assert.equal(IfcEditorProvider.viewType, "modelscript.ifcEditor");
  });

  it("buildIfcEditorPayload extracts BIM summary, spatial tree, 3D meshes, 2D floorplans, clashes, and diagnostics for simple-building.ifc", () => {
    assert.ok(fs.existsSync(SIMPLE_BUILDING_PATH), `Fixture missing: ${SIMPLE_BUILDING_PATH}`);
    const simpleIfc = fs.readFileSync(SIMPLE_BUILDING_PATH, "utf8");

    const payload = buildIfcEditorPayload(simpleIfc);

    assert.equal(payload.summary.schema, "IFC4");
    assert.equal(payload.summary.storeys.length, 2);
    assert.ok(payload.summary.elements.length >= 10);
    assert.ok(payload.summary.propertySets.length >= 6);
    assert.ok(payload.spatialTree.length >= 1);
    assert.equal(payload.spatialTree[0]?.ifcType, "IFCPROJECT");
    assert.ok(payload.meshes.length >= 8);
    assert.equal(payload.floorplans.length, 2);
    assert.ok(Array.isArray(payload.clashes));
    assert.ok(Array.isArray(payload.diagnostics));

    const roundTripped = JSON.parse(JSON.stringify(payload));
    assert.equal(roundTripped.summary.schema, "IFC4");
    assert.equal(roundTripped.floorplans.length, 2);
  });

  it("buildIfcEditorPayload detects 3D clashes and IFC lint diagnostics for noncompliant-clash.ifc", () => {
    assert.ok(fs.existsSync(NONCOMPLIANT_CLASH_PATH), `Fixture missing: ${NONCOMPLIANT_CLASH_PATH}`);
    const clashIfc = fs.readFileSync(NONCOMPLIANT_CLASH_PATH, "utf8");

    const payload = buildIfcEditorPayload(clashIfc);

    assert.equal(payload.summary.schema, "IFC4");
    assert.ok(payload.meshes.length >= 4);
    assert.ok(payload.floorplans.length >= 1);
    assert.ok(payload.clashes.length >= 1, "Expected at least one geometric clash in noncompliant-clash.ifc");
    assert.ok(
      payload.clashes.some(
        (c) => (c.elementA.id === 100 && c.elementB.id === 110) || (c.elementA.id === 110 && c.elementB.id === 100),
      ),
      "Expected hard clash between LowHeadroomBeam (#100) and ClashingSupplyDuct (#110)",
    );
    assert.ok(payload.diagnostics.length >= 1, "Expected lint diagnostics in noncompliant-clash.ifc");
  });

  it("applyIfcEditorWriteback applies applyTransform and updateProperty and rejects invalid messages", () => {
    const simpleIfc = fs.readFileSync(SIMPLE_BUILDING_PATH, "utf8");

    const translated = applyIfcEditorWriteback(simpleIfc, {
      type: "applyTransform",
      entityId: 70,
      deltaTranslation: [1.5, 0.25, 0],
    });
    assert.ok(translated !== null, "applyTransform should produce modified SPF text");
    assert.ok(translated.includes("IFCCARTESIANPOINT((4.5,0.25,0.0))"), "Expected translated placement point");

    const updatedProp = applyIfcEditorWriteback(simpleIfc, {
      type: "updateProperty",
      elementId: 70,
      psetName: "Pset_WallCommon",
      propName: "FireRating",
      newValue: "3HR",
    });
    assert.ok(updatedProp !== null, "updateProperty should produce modified SPF text");
    assert.ok(updatedProp.includes("IFCLABEL('3HR')"), "Expected updated FireRating property value");
    assert.ok(updatedProp.includes("IFCLABEL('2HR')"), "Shared Pset for #90 should remain untouched via CoW");

    assert.equal(applyIfcEditorWriteback(simpleIfc, null), null);
    assert.equal(applyIfcEditorWriteback(simpleIfc, { type: "unknownAction" }), null);
    assert.equal(
      applyIfcEditorWriteback(simpleIfc, {
        type: "applyTransform",
        entityId: 999999,
        deltaTranslation: [1, 0, 0],
      }),
      null,
    );
    assert.equal(
      applyIfcEditorWriteback(simpleIfc, {
        type: "updateProperty",
        elementId: 70,
        psetName: "",
        propName: "FireRating",
        newValue: "3HR",
      }),
      null,
    );
  });

  it("IfcEditorProvider.resolveCustomTextEditor handles ready, updateProperty WorkspaceEdit, applyTransform, change events, and disposal", async () => {
    const simpleIfc = fs.readFileSync(SIMPLE_BUILDING_PATH, "utf8");
    const docUri = vscode.Uri.file("/workspace/simple-building.ifc");
    const mockDoc = createMockDocument(docUri, simpleIfc);

    const appliedEdits: vscode.WorkspaceEdit[] = [];
    const changeEmitter = new vscode.EventEmitter<vscode.TextDocumentChangeEvent>();
    restorers.push(patchWorkspaceProp("onDidChangeTextDocument", changeEmitter.event));
    restorers.push(
      patchWorkspaceProp("applyEdit", async (edit: vscode.WorkspaceEdit) => {
        appliedEdits.push(edit);
        const entries = (edit as unknown as { entries: Array<{ newText: string }> }).entries;
        const last = entries[entries.length - 1];
        if (last && typeof last.newText === "string") {
          mockDoc.setText(last.newText);
        }
        return true;
      }),
    );

    const postedMessages: Array<{ type: string; data?: unknown }> = [];
    let receiveMessageHandler: ((msg: unknown) => Promise<void> | void) | undefined;
    let disposeHandler: (() => void) | undefined;

    const mockWebview: vscode.Webview = {
      cspSource: "vscode-webview://test",
      options: {},
      html: "",
      asWebviewUri: (uri: vscode.Uri) => uri,
      postMessage: async (msg: unknown) => {
        postedMessages.push(msg as { type: string; data?: unknown });
        return true;
      },
      onDidReceiveMessage: (listener: (msg: unknown) => unknown) => {
        receiveMessageHandler = listener as (msg: unknown) => Promise<void> | void;
        return new vscode.Disposable(() => {
          receiveMessageHandler = undefined;
        });
      },
    };

    const mockPanel = {
      webview: mockWebview,
      onDidDispose: (listener: () => void) => {
        disposeHandler = listener;
        return new vscode.Disposable(() => {
          disposeHandler = undefined;
        });
      },
    } as unknown as vscode.WebviewPanel;

    const mockContext = {
      extensionUri: vscode.Uri.file("/workspace/ext"),
      subscriptions: [],
    } as unknown as vscode.ExtensionContext;

    const provider = new IfcEditorProvider(mockContext);
    await provider.resolveCustomTextEditor(
      mockDoc as unknown as vscode.TextDocument,
      mockPanel,
      new vscode.CancellationTokenSource().token,
    );

    assert.equal(mockWebview.options.enableScripts, true);
    assert.ok(mockWebview.html.includes('http-equiv="Content-Security-Policy"'));
    assert.ok(!mockWebview.html.includes("https://"), "Webview HTML must not fetch external CDNs");
    assert.ok(mockWebview.html.includes("IFC BIM Inspector"));
    assert.ok(receiveMessageHandler, "Expected onDidReceiveMessage handler to be registered");

    await receiveMessageHandler({ type: "ready" });
    assert.equal(postedMessages.length, 1);
    assert.equal(postedMessages[0]?.type, "ifcModelData");
    const readyData = postedMessages[0]?.data as ReturnType<typeof buildIfcEditorPayload>;
    assert.equal(readyData.summary.schema, "IFC4");
    assert.equal(readyData.summary.storeys.length, 2);

    await receiveMessageHandler({
      type: "updateProperty",
      elementId: 70,
      psetName: "Pset_WallCommon",
      propName: "FireRating",
      newValue: "4HR",
    });

    assert.equal(appliedEdits.length, 1, "updateProperty should trigger WorkspaceEdit");
    const editEntries = (appliedEdits[0] as unknown as { entries: Array<{ uri: vscode.Uri; newText: string }> })
      .entries;
    assert.equal(editEntries[0]?.uri.toString(), docUri.toString());
    assert.ok(editEntries[0]?.newText.includes("IFCLABEL('4HR')"));
    assert.equal(postedMessages.length, 2);
    assert.equal(postedMessages[1]?.type, "ifcModelData");

    await receiveMessageHandler({
      type: "applyTransform",
      entityId: 70,
      deltaTranslation: [2, 0, 0],
    });
    assert.equal(appliedEdits.length, 2, "applyTransform should trigger WorkspaceEdit");
    assert.ok(mockDoc.getText().includes("IFCCARTESIANPOINT((5.0,0.0,0.0))"));
    assert.equal(postedMessages.length, 3);

    await receiveMessageHandler({ type: "requestRefresh" });
    assert.equal(postedMessages.length, 4);

    // Document change notification triggers debounced payload refresh
    mockDoc.setText(mockDoc.getText().replace("SimpleTwoStoreyBuilding", "UpdatedBuildingName"));
    changeEmitter.fire({ document: mockDoc as unknown as vscode.TextDocument } as vscode.TextDocumentChangeEvent);
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(postedMessages.length, 5);

    // Dispose stops subsequent message posting
    disposeHandler?.();
    await receiveMessageHandler?.({ type: "requestRefresh" });
    assert.equal(postedMessages.length, 5, "Disposed panel must not post further messages");
    changeEmitter.dispose();
  });
});
