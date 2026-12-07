// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleApplyCadEdit } from "../src/handlers/cadEditHandler.js";
import { evaluateModelScriptCadToComponents } from "../src/handlers/msxCadEvaluator.js";
import type { LspContext } from "../src/lsp-context.js";

function makeMockContext(files: Record<string, { text: string; languageId: string }>): LspContext {
  return {
    documents: {
      get: (uri: string) => {
        const entry = files[uri];
        if (!entry) return undefined;
        return {
          uri,
          languageId: entry.languageId,
          getText: () => entry.text,
        };
      },
    },
    documentManager: {
      documentTrees: new Map(),
    },
    parserService: {
      ensureLanguageParserLoaded: async () => {},
      getParser: () => undefined,
    },
  } as unknown as LspContext;
}

describe("Unified .msx Direct B-Rep & Parametric CAD End-to-End", () => {
  it("writes back update_parameter, edit_feature, hole, mirror, draft, mate, and sheet-metal edits via handleApplyCadEdit", async () => {
    const src = `// @range(10, 100, 5)
let width = 30;
let sk = sketch(plane: "XY", profile: [[0, 0], [30, 0], [30, 20], [0, 20]]);
let body = extrude(sk, depth: 10);
return body;
`;
    const uri = "file:///part.msx";
    const ctx = makeMockContext({ [uri]: { text: src, languageId: "modelscript" } });

    const pRes = await handleApplyCadEdit(ctx, {
      uri,
      kind: "update_parameter",
      payload: { parameterName: "width", newValue: 45 },
    });
    assert.strictEqual(pRes.applied, true);
    assert.ok(pRes.updatedSource?.includes("let width = 45;"));

    const eRes = await handleApplyCadEdit(ctx, {
      uri,
      kind: "edit_feature",
      payload: { featureId: "body", updatedArgs: { depth: 22 } },
    });
    assert.strictEqual(eRes.applied, true);
    assert.ok(eRes.updatedSource?.includes("depth: 22"));

    let cur = eRes.updatedSource!;
    for (const [kind, payload] of [
      ["hole", { diameter: 6, depth: 12, centroid: [15, 10, 10] }],
      ["mirror", { mirrorPlane: "YZ" }],
      ["draft", { angleDeg: 4 }],
      [
        "mate",
        {
          componentName: "body",
          faceId: "face_0",
          partnerComponent: "body",
          partnerFaceId: "face_1",
          mateKind: "revolute",
        },
      ],
      ["base_flange", { distance: 50, length: 30, thickness: 2 }],
      ["edge_flange", { side: "north", length: 14, angleDeg: 90, bendRadius: 2 }],
    ] as const) {
      const res = await handleApplyCadEdit(ctx, {
        uri,
        documentText: cur,
        kind,
        payload: payload as Record<string, unknown>,
      });
      assert.strictEqual(res.applied, true, `Expected ${kind} edit to apply`);
      cur = res.updatedSource!;
    }
    assert.ok(cur.includes("edgeFlange("));
  });

  it("evaluates rollbackIndex truncation, LRU cache hits, and provenance tags in evaluateModelScriptCadToComponents", async () => {
    const msx = `
let sk = sketch(plane: "XY", profile: [[0, 0], [20, 0], [20, 20], [0, 20]]);
let body = extrude(sk, depth: 10);
let h = hole(body, position: [10, 10, 5], diameter: 6, depth: 12);
return h;
`;
    const rolled = await evaluateModelScriptCadToComponents(msx, {
      uri: "file:///roll.msx",
      rollbackIndex: 1,
      engine: "auto",
    });
    assert.strictEqual(rolled.length, 1);
    assert.strictEqual(rolled[0]!.name, "body");
    const cachedHit = await evaluateModelScriptCadToComponents(msx, {
      uri: "file:///roll.msx",
      rollbackIndex: 1,
      engine: "auto",
    });
    assert.strictEqual(cachedHit, rolled, "Expected identical LRU cache hit");

    const full = await evaluateModelScriptCadToComponents(msx, { uri: "file:///roll.msx", engine: "auto" });
    assert.strictEqual(full[0]!.name, "h");
    const topo = (full[0]!.proceduralMesh as { topology?: { faces: Array<{ provenanceId?: string }> } }).topology;
    assert.ok(topo && topo.faces.some((f) => f.provenanceId?.startsWith("h.")));
  });
});
