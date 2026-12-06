// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerCompletionProvider } from "../src/providers/completionProvider.js";
import { registerDefinitionProvider } from "../src/providers/definitionProvider.js";
import { registerHoverProvider } from "../src/providers/hoverProvider.js";
import { registerInlayHintProvider } from "../src/providers/inlayHintProvider.js";
import {
  collectThreadRenameEdits,
  getThreadsCompletions,
  getThreadsInlayHints,
  parseThreadsDocument,
  resolveThreadsDefinitionLocation,
} from "../src/providers/threads-language-support.js";
import { registerWorkspaceFeaturesProvider } from "../src/providers/workspaceFeaturesProvider.js";

function makeDocsStore(docs: TextDocument[]) {
  const byUri = new Map(docs.map((d) => [d.uri, d]));
  return {
    get: (uri: string) => byUri.get(uri),
    all: () => Array.from(byUri.values()),
  };
}

describe("First-Class .threads LSP Support & Hover Sensitivity", () => {
  it("parses .threads lines with exact UTF-16 character offsets across affine and rollup expressions", () => {
    const text = [
      "# Digital thread links",
      "frame.scad::r <-> 2 * CAD::Shaft.radius [tol=1%] [policy=auto]",
      "// Comment line",
      "total_m -> sum(A.m, B.m) [rel=verifies]",
    ].join("\n");

    const parsed = parseThreadsDocument(text);
    assert.strictEqual(parsed.length, 2);

    const first = parsed[0]!;
    assert.strictEqual(first.line, 1);
    assert.strictEqual(first.lhs.text, "frame.scad::r");
    assert.strictEqual(first.rawLine.slice(first.lhs.startChar, first.lhs.endChar), "frame.scad::r");
    assert.strictEqual(first.arrow.kind, "<->");
    assert.strictEqual(first.rawLine.slice(first.arrow.startChar, first.arrow.endChar), "<->");
    assert.strictEqual(first.rhsTargets.length, 1);
    assert.strictEqual(first.rhsTarget?.text, "CAD::Shaft.radius");
    assert.strictEqual(first.rawLine.slice(first.rhsTarget!.startChar, first.rhsTarget!.endChar), "CAD::Shaft.radius");
    assert.strictEqual(first.options[0]?.options["tol"], "1%");
    assert.strictEqual(first.options[1]?.options["policy"], "auto");

    const second = parsed[1]!;
    assert.strictEqual(second.line, 3);
    assert.deepStrictEqual(
      second.rhsTargets.map((t) => t.text),
      ["A.m", "B.m"],
    );
    for (const tok of second.rhsTargets) {
      assert.strictEqual(second.rawLine.slice(tok.startChar, tok.endChar), tok.text);
    }
  });

  it("resolves .threads Go-to-Definition for CAD::Shaft.radius, frame.scad::r, and @thread: directives", () => {
    const threadsUri = "file:///ws/modelscript.threads";
    const threadsText = ["frame.scad::r <-> 2 * CAD::Shaft.radius [tol=1%]", "total_mass -> sum(A.m, B.m)"].join("\n");
    const threadsDoc = TextDocument.create(threadsUri, "threads", 1, threadsText);

    const scadUri = "file:///ws/frame.scad";
    const scadText = "// radius r comment should be skipped\nr = 12.5;\n";
    const scadDoc = TextDocument.create(scadUri, "scad", 1, scadText);

    const sysmlUri = "file:///ws/Shaft.sysml";
    const sysmlText = ["package CAD {", "  part def Shaft {", "    attribute radius : Real = 6.25;", "  }", "}"].join(
      "\n",
    );
    const sysmlDoc = TextDocument.create(sysmlUri, "sysml2", 1, sysmlText);

    const moAUri = "file:///ws/A.mo";
    const moADoc = TextDocument.create(moAUri, "modelica", 1, "model A\n  parameter Real m = 3.0;\nend A;\n");

    const moBUri = "file:///ws/B.mo";
    const moBDoc = TextDocument.create(
      moBUri,
      "modelica",
      1,
      "model B\n  // @thread: m -> frame.scad::r\n  parameter Real m = 4.0;\nend B;\n",
    );

    const docs = makeDocsStore([threadsDoc, scadDoc, sysmlDoc, moADoc, moBDoc]);

    let defHandler: any = null;
    const mockConn: any = {
      onDefinition: (h: any) => {
        defHandler = h;
      },
      onTypeDefinition: () => {},
    };
    registerDefinitionProvider(mockConn, docs as any, new Map(), new Map());
    assert.ok(defHandler);

    // 1. Click on `frame.scad::r` (LHS)
    const rPos = { line: 0, character: 12 };
    const rLoc = defHandler({ textDocument: { uri: threadsUri }, position: rPos });
    assert.ok(rLoc);
    assert.strictEqual(rLoc.uri, scadUri);
    assert.strictEqual(rLoc.range.start.line, 1);
    assert.strictEqual(scadDoc.getText(rLoc.range), "r");

    // 2. Click on `CAD::Shaft.radius` inside `2 * CAD::Shaft.radius` (RHS)
    const radiusChar = threadsText.split("\n")[0]!.indexOf("radius") + 2;
    const radiusLoc = defHandler({
      textDocument: { uri: threadsUri },
      position: { line: 0, character: radiusChar },
    });
    assert.ok(radiusLoc);
    assert.strictEqual(radiusLoc.uri, sysmlUri);
    assert.strictEqual(radiusLoc.range.start.line, 2);
    assert.strictEqual(sysmlDoc.getText(radiusLoc.range), "radius");

    // 3. Click on `B.m` inside `sum(A.m, B.m)`
    const bmChar = threadsText.split("\n")[1]!.indexOf("B.m") + 2;
    const bmLoc = resolveThreadsDefinitionLocation(threadsText, { line: 1, character: bmChar }, docs);
    assert.ok(bmLoc);
    assert.strictEqual(bmLoc.uri, moBUri);
    assert.strictEqual(bmLoc.range.start.line, 2);
    assert.strictEqual(moBDoc.getText(bmLoc.range), "m");

    // 4. Click on `@thread:` RHS target inside B.mo
    const moLine1 = moBDoc.getText().split("\n")[1]!;
    const threadTargetChar = moLine1.indexOf("frame.scad::r") + 12;
    const commentLoc = defHandler({
      textDocument: { uri: moBUri },
      position: { line: 1, character: threadTargetChar },
    });
    assert.ok(commentLoc);
    assert.strictEqual(commentLoc.uri, scadUri);
    assert.strictEqual(scadDoc.getText(commentLoc.range), "r");
  });

  it("provides .threads completions with workspace symbols, rollups, arrows, and bracket options", () => {
    const threadsUri = "file:///ws/modelscript.threads";
    const threadsText = "frame.scad::r -> ";
    const threadsDoc = TextDocument.create(threadsUri, "threads", 1, threadsText);

    const scadDoc = TextDocument.create("file:///ws/frame.scad", "scad", 1, "r = 12.5;\nfin_height = 40;\n");
    const sysmlDoc = TextDocument.create(
      "file:///ws/Design.sysml",
      "sysml2",
      1,
      "package CAD {\n  part def Shaft {\n    attribute radius : Real = 12.5;\n  }\n}\n",
    );
    const moDoc = TextDocument.create(
      "file:///ws/Motor.mo",
      "modelica",
      1,
      "model Motor\n  // @thread: \n  parameter Real rpm = 1500;\nend Motor;\n",
    );
    const docs = makeDocsStore([threadsDoc, scadDoc, sysmlDoc, moDoc]);

    let completionHandler: any = null;
    const mockConn: any = {
      onCompletion: (h: any) => {
        completionHandler = h;
      },
    };
    registerCompletionProvider(mockConn, docs as any, new Map(), new Map());
    assert.ok(completionHandler);

    const items = completionHandler({
      textDocument: { uri: threadsUri },
      position: { line: 0, character: threadsText.length },
    });
    const labels = items.map((i: any) => i.label);

    assert.ok(labels.includes("frame.scad::r"));
    assert.ok(labels.includes("frame.scad::fin_height"));
    assert.ok(labels.includes("CAD::Shaft.radius"));
    assert.ok(labels.includes("Motor.mo::rpm"));
    assert.ok(labels.includes("sum()"));
    assert.ok(labels.includes("[policy=auto]"));
    assert.ok(labels.includes("[policy=approve]"));
    assert.ok(labels.includes("[policy=locked]"));
    assert.ok(labels.includes("[tol=1%]"));
    assert.ok(labels.includes("[abs_tol=0.1]"));
    assert.ok(labels.includes("[rel=verifies]"));

    // Also test `@thread:` line completion inside Modelica
    const moThreadLine = moDoc.getText().split("\n")[1]!;
    const moItems = completionHandler({
      textDocument: { uri: moDoc.uri },
      position: { line: 1, character: moThreadLine.length },
    });
    assert.ok(moItems.some((i: any) => i.label === "frame.scad::fin_height"));

    // Also test arrow suggestions before arrow is typed
    const arrowItems = getThreadsCompletions("frame.scad::r ", { line: 0, character: 14 }, docs);
    assert.ok(arrowItems.some((i) => i.label === "<->"));
    assert.ok(arrowItems.some((i) => i.label === "->"));
    assert.ok(arrowItems.some((i) => i.label === "<-"));
  });

  it("emits .threads InlayHints with ✓ on aligned lines and ⚠ on drifted lines", async () => {
    const threadsUri = "file:///ws/modelscript.threads";
    const threadsText = [
      "frame.scad::width <-> Sim.mo::width_m [tol=1%]",
      "frame.scad::height <-> Sim.mo::height_m [tol=1%]",
    ].join("\n");
    const threadsDoc = TextDocument.create(threadsUri, "threads", 1, threadsText);

    const scadDoc = TextDocument.create("file:///ws/frame.scad", "scad", 1, "width = 10;\nheight = 25;\n");
    const moDoc = TextDocument.create(
      "file:///ws/Sim.mo",
      "modelica",
      1,
      "model Sim\n  parameter Real width_m = 10;\n  parameter Real height_m = 30;\nend Sim;\n",
    );
    const docs = makeDocsStore([threadsDoc, scadDoc, moDoc]);

    const directHints = getThreadsInlayHints(threadsUri, threadsText, docs);
    assert.strictEqual(directHints.length, 2);
    assert.ok(String(directHints[0]!.label).includes("✓"));
    assert.ok(String(directHints[1]!.label).includes("⚠"));

    // Test end-to-end via registerInlayHintProvider even when fileIndex is undefined
    let inlayHandler: any = null;
    const mockContext: any = {
      connection: {
        onRequest: (method: string, h: any) => {
          if (method === "textDocument/inlayHint") inlayHandler = h;
        },
      },
      documents: docs,
      workspaceManager: {
        getWorkspaceIndex: () => undefined,
      },
      settings: {
        inlayHints: { enabled: true },
      },
    };
    registerInlayHintProvider(mockContext);
    assert.ok(inlayHandler);

    const hints = await inlayHandler({
      textDocument: { uri: threadsUri },
      range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } },
    });
    assert.strictEqual(hints.length, 2);
    assert.strictEqual(hints[0].position.line, 0);
    assert.strictEqual(hints[0].position.character, threadsText.split("\n")[0]!.length);
    assert.ok(String(hints[0].label).includes("✓"));
    assert.strictEqual(hints[1].position.line, 1);
    assert.ok(String(hints[1].label).includes("⚠"));
  });

  it("updates modelscript.threads and @thread: comments on cross-file parameter rename", async () => {
    const scadUri = "file:///ws/fin.scad";
    const scadText = "fin_height = 50;\ncube([10, 2, fin_height]);\n";
    const scadDoc = TextDocument.create(scadUri, "scad", 1, scadText);

    const threadsUri = "file:///ws/modelscript.threads";
    const threadsText = [
      "fin.scad::fin_height <-> Thermo.mo::fin_h [tol=1%]",
      "other.scad::fin_height -> Thermo.mo::other_h",
      "# fin_height comment untouched",
    ].join("\n");
    const threadsDoc = TextDocument.create(threadsUri, "threads", 1, threadsText);

    const moUri = "file:///ws/Thermo.mo";
    const moText = [
      "model Thermo",
      "  // @thread: fin_h <-> fin.scad::fin_height",
      '  parameter Real fin_h = 50 annotation(__modelscript(thread = "<-> fin.scad::fin_height"));',
      "end Thermo;",
    ].join("\n");
    const moDoc = TextDocument.create(moUri, "modelica", 1, moText);

    const docs = makeDocsStore([scadDoc, threadsDoc, moDoc]);

    // Unit check of collectThreadRenameEdits
    const directEdits = collectThreadRenameEdits("fin_height", "fin_span", scadUri, docs);
    assert.strictEqual(directEdits[threadsUri]?.length, 1);
    assert.strictEqual(directEdits[moUri]?.length, 2);

    // End-to-end via registerWorkspaceFeaturesProvider onRenameRequest
    let renameHandler: any = null;
    const mockConn: any = {
      onDocumentSymbol: () => {},
      onWorkspaceSymbol: () => {},
      onReferences: () => {},
      onPrepareRename: () => {},
      onRenameRequest: (h: any) => {
        renameHandler = h;
      },
      onCodeAction: () => {},
      onRequest: () => {},
    };
    registerWorkspaceFeaturesProvider(
      mockConn,
      docs as any,
      new Map(),
      async () => {},
      async () => ({ symbols: new Map(), byName: new Map() }),
    );
    assert.ok(renameHandler);

    const wsEdit = await renameHandler({
      textDocument: { uri: scadUri },
      position: { line: 0, character: 3 }, // inside `fin_height`
      newName: "fin_span",
    });
    assert.ok(wsEdit?.changes);

    const updatedScad = TextDocument.applyEdits(scadDoc, wsEdit.changes[scadUri] ?? []);
    assert.strictEqual(updatedScad, "fin_span = 50;\ncube([10, 2, fin_span]);\n");

    const updatedThreads = TextDocument.applyEdits(threadsDoc, wsEdit.changes[threadsUri] ?? []);
    assert.ok(updatedThreads.includes("fin.scad::fin_span <-> Thermo.mo::fin_h [tol=1%]"));
    assert.ok(updatedThreads.includes("other.scad::fin_height -> Thermo.mo::other_h"));
    assert.ok(updatedThreads.includes("# fin_height comment untouched"));

    const updatedMo = TextDocument.applyEdits(moDoc, wsEdit.changes[moUri] ?? []);
    assert.ok(updatedMo.includes("// @thread: fin_h <-> fin.scad::fin_span"));
    assert.ok(updatedMo.includes('thread = "<-> fin.scad::fin_span"'));
  });

  it("displays Digital Thread Sensitivity on hover when a SysML requirement is present", async () => {
    const moUri = "file:///ws/Cooling.mo";
    const moText = [
      "model Cooling",
      '  parameter Real fin_height = 50 annotation(__modelscript(thread = "-> Req.sysml::max_fin_height"));',
      "end Cooling;",
    ].join("\n");
    const moDoc = TextDocument.create(moUri, "modelica", 1, moText);

    const sysmlUri = "file:///ws/Req.sysml";
    const sysmlText = [
      "package Req {",
      "  requirement def FinEnvelope {",
      "    require constraint { max_fin_height <= 60 }",
      "  }",
      "}",
    ].join("\n");
    const sysmlDoc = TextDocument.create(sysmlUri, "sysml2", 1, sysmlText);

    const docs = makeDocsStore([moDoc, sysmlDoc]);

    let hoverHandler: any = null;
    const mockConn: any = {
      onHover: (h: any) => {
        hoverHandler = h;
      },
    };
    const mockBridge: any = {
      hover: () => ({
        contents: "```modelica\nparameter Real fin_height = 50\n```",
        range: { start: { line: 1, character: 17 }, end: { line: 1, character: 27 } },
      }),
    };
    const validationService: any = {
      documentLSPBridges: new Map([[moUri, mockBridge]]),
    };

    registerHoverProvider(mockConn, docs as any, validationService);
    assert.ok(hoverHandler);

    const hoverRes = await hoverHandler({
      textDocument: { uri: moUri },
      position: { line: 1, character: 20 },
    });
    assert.ok(hoverRes);
    const md = typeof hoverRes.contents === "string" ? hoverRes.contents : hoverRes.contents.value;
    assert.ok(md.includes("Polyglot Digital Thread"), `Expected Digital Thread card in:\n${md}`);
    assert.ok(md.includes("**Sensitivity:**"), `Expected Sensitivity line in:\n${md}`);
  });
});
