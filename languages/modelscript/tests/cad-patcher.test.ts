// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { extractModelScriptFeatureTimeline, ModelScriptCadPatcher, ModelScriptCompiler } from "../src/index.js";

function assertCleanParse(compiler: ModelScriptCompiler, code: string): void {
  const tree = compiler.parse(code);
  assert.ok(tree.rootNode, "Expected parsed CST rootNode");
  assert.equal((tree.rootNode as { hasError?: boolean }).hasError ?? false, false, "CST must not contain parse errors");
  const parseErrors = compiler.lint(code).filter((d) => d.code === 1001);
  assert.equal(parseErrors.length, 0, `Unexpected parse errors: ${JSON.stringify(parseErrors)}`);
}

test("ModelScriptCadPatcher patches extrude depth in place on push_pull", async () => {
  const compiler = new ModelScriptCompiler();
  await compiler.init();

  const src = `let sk = sketch(plane: XY);
let plate = extrude(sk, depth: 10);
return plate;
`;
  const tree = compiler.parse(src);
  const res = ModelScriptCadPatcher.applyDirectEdit(src, tree.rootNode, {
    kind: "push_pull",
    componentName: "plate",
    faceId: "face_0",
    distance: 4.5,
    normal: [0, 0, 1],
    isDelta: true,
  });

  assert.equal(res.applied, true);
  assert.ok(res.updatedSource.includes("depth: 14.5"), `Got:\n${res.updatedSource}`);
  assertCleanParse(compiler, res.updatedSource);
});

test("ModelScriptCadPatcher performs single-variable affine inversion", async () => {
  const compiler = new ModelScriptCompiler();
  await compiler.init();

  const src = `// Preserve header comment
let h: f64 = 10;
let sk = sketch(plane: XY);
let plate = extrude(sk, depth: h * 2);
return plate;
`;
  const tree = compiler.parse(src);
  const res = ModelScriptCadPatcher.applyDirectEdit(src, tree.rootNode, {
    kind: "push_pull",
    componentName: "plate",
    faceId: "face_0",
    distance: 26,
    isDelta: false,
  });

  assert.equal(res.applied, true);
  assert.equal(res.invertedVariable, "h");
  assert.ok(res.updatedSource.includes("let h: f64 = 13;"), `Got:\n${res.updatedSource}`);
  assert.ok(res.updatedSource.includes("// Preserve header comment"));
  assertCleanParse(compiler, res.updatedSource);
});

test("ModelScriptCadPatcher safely locks multi-variable formulas", async () => {
  const compiler = new ModelScriptCompiler();
  await compiler.init();

  const src = `let a = 5;
let b = 7;
let sk = sketch(plane: XY);
let plate = extrude(sk, depth: a + b);
return plate;
`;
  const tree = compiler.parse(src);
  const res = ModelScriptCadPatcher.applyDirectEdit(src, tree.rootNode, {
    kind: "push_pull",
    componentName: "plate",
    faceId: "face_0",
    distance: 20,
    isDelta: false,
  });

  assert.equal(res.applied, false);
  assert.equal(res.locked, true);
  assert.equal(res.updatedSource, src);
  assert.ok(res.lockReason && res.lockReason.length > 0);
});

test("ModelScriptCadPatcher appends fillet, chamfer, shell, and deleteFaces steps before return", async () => {
  const compiler = new ModelScriptCompiler();
  await compiler.init();

  const src = `let plate = box(width: 40, height: 20, depth: 10);
return plate;
`;

  const t1 = compiler.parse(src);
  const r1 = ModelScriptCadPatcher.applyDirectEdit(src, t1.rootNode, {
    kind: "fillet_edge",
    edgeIds: ["edge_0", "edge_1"],
    radius: 2.5,
  });
  assert.equal(r1.applied, true);
  assert.ok(r1.updatedSource.includes('let fillet_1 = fillet(plate, edges: ["edge_0", "edge_1"], radius: 2.5);'));
  assert.ok(r1.updatedSource.includes("return fillet_1;"));
  assertCleanParse(compiler, r1.updatedSource);

  const t2 = compiler.parse(r1.updatedSource);
  const r2 = ModelScriptCadPatcher.applyDirectEdit(r1.updatedSource, t2.rootNode, {
    kind: "shell_face",
    faceId: "face_5",
    thickness: 1.5,
  });
  assert.equal(r2.applied, true);
  assert.ok(r2.updatedSource.includes('let shell_1 = shell(fillet_1, thickness: 1.5, openFaces: ["face_5"]);'));
  assert.ok(r2.updatedSource.includes("return shell_1;"));
  assertCleanParse(compiler, r2.updatedSource);

  const t3 = compiler.parse(r2.updatedSource);
  const r3 = ModelScriptCadPatcher.applyDirectEdit(r2.updatedSource, t3.rootNode, {
    kind: "delete_face",
    faceId: "face_2",
  });
  assert.equal(r3.applied, true);
  assert.ok(r3.updatedSource.includes('let defeature_1 = deleteFaces(shell_1, faces: ["face_2"]);'));
  assert.ok(r3.updatedSource.includes("return defeature_1;"));
  assertCleanParse(compiler, r3.updatedSource);
});

test("ModelScriptCadPatcher commits 2D sketch profiles for extrude, cut, and revolve", async () => {
  const compiler = new ModelScriptCompiler();
  await compiler.init();

  const emptySrc = "";
  const t0 = compiler.parse(emptySrc);
  const extrudeRes = ModelScriptCadPatcher.applyDirectEdit(emptySrc, t0.rootNode, {
    kind: "commit_sketch",
    sketch: {
      planeKind: "datum",
      datum: "XY",
      profiles: [
        {
          points: [
            [0, 0],
            [40, 0],
            [40, 20],
            [0, 20],
          ],
          isHole: false,
        },
      ],
      operation: "extrude",
      depth: 12,
    },
  });
  assert.equal(extrudeRes.applied, true);
  assert.ok(extrudeRes.updatedSource.includes('sketch(plane: "XY"'));
  assert.ok(extrudeRes.updatedSource.includes("extrude(sketch_1, depth: 12)"));
  assertCleanParse(compiler, extrudeRes.updatedSource);

  const cutBase = `${extrudeRes.updatedSource}return extrude_1;\n`;
  const t1 = compiler.parse(cutBase);
  const cutRes = ModelScriptCadPatcher.applyDirectEdit(cutBase, t1.rootNode, {
    kind: "commit_sketch",
    sketch: {
      planeKind: "face",
      faceId: "face_5",
      profiles: [
        {
          points: [
            [10, 5],
            [30, 5],
            [30, 15],
            [10, 15],
          ],
          isHole: false,
        },
      ],
      operation: "cut",
      depth: 8,
    },
  });
  assert.equal(cutRes.applied, true);
  assert.ok(cutRes.updatedSource.includes('sketch(face: "face_5"'));
  assert.ok(cutRes.updatedSource.includes("cut(extrude_1, sketch_2, depth: 8)"));
  assert.ok(cutRes.updatedSource.includes("return cut_1;"));
  assertCleanParse(compiler, cutRes.updatedSource);
});

test("ModelScriptCadPatcher extracts feature timeline, adds patterns, and toggles suppression", async () => {
  const compiler = new ModelScriptCompiler();
  await compiler.init();

  const src = `let sk = sketch(plane: "XY", profile: [[0, 0], [10, 0], [10, 10], [0, 10]]);
let boss = extrude(sk, depth: 5);
return boss;
`;
  const t0 = compiler.parse(src);
  const timeline = extractModelScriptFeatureTimeline(src, t0.rootNode);
  assert.equal(timeline.length, 2);
  assert.equal(timeline[0]!.op, "sketch");
  assert.equal(timeline[1]!.op, "extrude");
  assert.deepEqual(timeline[1]!.dependencies, ["sk"]);

  const patRes = ModelScriptCadPatcher.applyDirectEdit(src, t0.rootNode, {
    kind: "linear_pattern",
    pattern: { kind: "linear", axis: [1, 0, 0], spacing: 20, count: 4 },
  });
  assert.equal(patRes.applied, true);
  assert.ok(patRes.updatedSource.includes("linearPattern(boss, axis: [1, 0, 0], spacing: 20, count: 4)"));
  assert.ok(patRes.updatedSource.includes("return linpat_1;"));
  assertCleanParse(compiler, patRes.updatedSource);

  const t1 = compiler.parse(patRes.updatedSource);
  const supRes = ModelScriptCadPatcher.applyDirectEdit(patRes.updatedSource, t1.rootNode, {
    kind: "toggle_suppress_feature",
    featureId: "linpat_1",
  });
  assert.equal(supRes.applied, true);
  assert.ok(supRes.updatedSource.includes("// @suppress let linpat_1"));

  const t2 = compiler.parse(supRes.updatedSource);
  const timelineWithSup = extractModelScriptFeatureTimeline(supRes.updatedSource, t2.rootNode);
  const linpatEntry = timelineWithSup.find((f) => f.name === "linpat_1");
  assert.ok(linpatEntry && linpatEntry.suppressed === true, "Suppressed feature should remain in timeline");

  const unsupRes = ModelScriptCadPatcher.applyDirectEdit(supRes.updatedSource, t2.rootNode, {
    kind: "toggle_suppress_feature",
    featureId: "linpat_1",
  });
  assert.equal(unsupRes.applied, true);
  assert.ok(!unsupRes.updatedSource.includes("// @suppress"));
  assertCleanParse(compiler, unsupRes.updatedSource);
});
