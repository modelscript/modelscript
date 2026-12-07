// SPDX-License-Identifier: AGPL-3.0-or-later

import { invertAffineExpression } from "@modelscript/cad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractModelScriptFeatureTimeline,
  extractModelScriptParameters,
  ModelScriptCadPatcher,
  ModelScriptCompiler,
  type ModelScriptCstNode,
} from "../src/index.js";

describe("ModelScriptCadPatcher Tier 1-3 direct edits, feature editing & Variable Studio", () => {
  it("extracts scalar parameters with @range / @config annotations and updates them in place", async () => {
    const compiler = new ModelScriptCompiler();
    await compiler.init();
    const src = `// @range(10, 80, 5)
let width = 40;
// @config("M6", "M8", "M10")
let threadSize = "M8";
let plate = box(width: width, height: 20, depth: 5);
return plate;
`;
    const tree = compiler.parse(src);
    const params = extractModelScriptParameters(src, tree.rootNode as ModelScriptCstNode);
    assert.strictEqual(params.length, 2);
    assert.strictEqual(params[0]!.name, "width");
    assert.strictEqual(params[0]!.min, 10);
    assert.strictEqual(params[0]!.max, 80);
    assert.deepStrictEqual(params[1]!.configOptions, ["M6", "M8", "M10"]);

    const updated = ModelScriptCadPatcher.applyDirectEdit(
      src,
      tree.rootNode as ModelScriptCstNode,
      { kind: "update_parameter", parameterName: "width", parameterValue: 55 },
      invertAffineExpression,
    );
    assert.strictEqual(updated.applied, true);
    assert.ok(updated.updatedSource.includes("let width = 55;"));
    tree.delete();
  });

  it("edits existing feature arguments in place and appends hole, mirror, draft, mate, and sheet-metal ops", async () => {
    const compiler = new ModelScriptCompiler();
    await compiler.init();
    const src = `
let s = sketch(plane: "XY", profile: [[0, 0], [20, 0], [20, 20], [0, 20]]);
let body = extrude(s, depth: 10);
return body;
`;
    const tree = compiler.parse(src);
    const edited = ModelScriptCadPatcher.applyDirectEdit(
      src,
      tree.rootNode as ModelScriptCstNode,
      { kind: "edit_feature", featureId: "body", updatedArgs: { depth: 24 } },
      invertAffineExpression,
    );
    assert.strictEqual(edited.applied, true);
    assert.ok(edited.updatedSource.includes("depth: 24"));

    let cur = edited.updatedSource;
    for (const op of [
      { kind: "hole" as const, diameter: 6, depth: 12, centroid: [10, 10, 12] as const },
      { kind: "mirror" as const, mirrorPlane: "YZ" as const },
      { kind: "draft" as const, angleDeg: 4 },
      { kind: "edge_flange" as const, side: "north" as const, length: 18 },
    ]) {
      const t = compiler.parse(cur);
      const r = ModelScriptCadPatcher.applyDirectEdit(
        cur,
        t.rootNode as ModelScriptCstNode,
        op,
        invertAffineExpression,
      );
      t.delete();
      assert.strictEqual(r.applied, true);
      cur = r.updatedSource;
    }

    const finalTree = compiler.parse(cur);
    const timeline = extractModelScriptFeatureTimeline(cur, finalTree.rootNode as ModelScriptCstNode);
    finalTree.delete();
    assert.ok(timeline.some((i) => i.op === "hole"));
    assert.ok(timeline.some((i) => i.op === "mirror"));
    assert.ok(timeline.some((i) => i.op === "draft"));
    assert.ok(timeline.some((i) => i.op === "edgeFlange"));
    tree.delete();
  });
});
