// SPDX-License-Identifier: AGPL-3.0-or-later

import { computeSolidAABB, ManifoldWorker } from "@modelscript/cad";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  compileScadToSolid,
  computeScadSemanticTokensData,
  formatScadDocument,
  getScadCodeActions,
  getScadCompletions,
  getScadHover,
  getScadSignatureHelp,
  lintScad,
  scanScadDeclarations,
} from "../src/index.js";

function computeMeshXYArea(mesh: { vertices: Float32Array | number[]; indices: Uint32Array | number[] }): number {
  // Compute positive upward (+Z) cap area of an extruded 2D solid
  let area = 0;
  const v = mesh.vertices;
  const idx = mesh.indices;
  for (let i = 0; i + 2 < idx.length; i += 3) {
    const a = idx[i]! * 3;
    const b = idx[i + 1]! * 3;
    const c = idx[i + 2]! * 3;
    const ax = v[a]!,
      ay = v[a + 1]!,
      az = v[a + 2]!;
    const bx = v[b]!,
      by = v[b + 1]!,
      bz = v[b + 2]!;
    const cx = v[c]!,
      cy = v[c + 1]!,
      cz = v[c + 2]!;
    // Outward normal Z component
    const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (nz > 1e-6 && Math.abs(az - bz) < 1e-4 && Math.abs(az - cz) < 1e-4) {
      area += nz * 0.5;
    }
  }
  return area;
}

describe("@modelscript/scad Full LSP Suite & Upgraded Evaluator", () => {
  const multiLineScad = `// Parametric bracket
$fn = 48;
bracket_width = 40;
pts = [
  [0, 0],
  [20, 0],
  [10, 15]
];

function compute_area(
  w = 10,
  h = 20
) = w * h;

module mounting_plate(
  width = bracket_width,
  thickness = 5
) {
  difference() {
    cube([width, 30, thickness], center = true);
    cylinder(h = thickness + 2, r = 4, center = true);
  }
}

translate([0, 0, 10])
  mounting_plate(width = 50, thickness = 6);
`;

  test("scanScadDeclarations handles multi-line module, function, and parameter declarations", () => {
    const decls = scanScadDeclarations(multiLineScad);
    const mod = decls.find((d) => d.kind === "module" && d.name === "mounting_plate");
    assert.ok(mod, "Should parse multi-line module declaration");
    assert.equal(mod.params?.length, 2);
    assert.equal(mod.params?.[0]?.name, "width");
    assert.equal(mod.params?.[1]?.defaultValue, "5");

    const fn = decls.find((d) => d.kind === "function" && d.name === "compute_area");
    assert.ok(fn, "Should parse multi-line function declaration");
    assert.equal(fn.params?.length, 2);
    assert.ok(fn.detail.includes("w * h"));

    const pts = decls.find((d) => d.kind === "variable" && d.name === "pts");
    assert.ok(pts, "Should parse multi-line vector parameter declaration");
    assert.ok(pts.detail.includes("[20, 0]"));
  });

  test("getScadHover provides rich docs for built-ins and user symbols", () => {
    const cubeHover = getScadHover(multiLineScad, multiLineScad.indexOf("cube") + 2);
    assert.ok(cubeHover?.contents.value.includes("cube(size"));

    const diffHover = getScadHover(multiLineScad, multiLineScad.indexOf("difference") + 3);
    assert.ok(diffHover?.contents.value.includes("Subtracts"));

    const fnVarHover = getScadHover(multiLineScad, multiLineScad.indexOf("$fn") + 1);
    assert.ok(fnVarHover?.contents.value.includes("fragments"));

    const modHover = getScadHover(multiLineScad, multiLineScad.lastIndexOf("mounting_plate") + 3);
    assert.ok(modHover?.contents.value.includes("module mounting_plate("));
    assert.ok(modHover?.contents.value.includes("width = bracket_width"));

    const paramHover = getScadHover(multiLineScad, multiLineScad.indexOf("bracket_width") + 3);
    assert.ok(paramHover?.contents.value.includes("bracket_width = 40;"));
  });

  test("getScadCompletions returns built-ins, special vars, and user symbols", () => {
    const all = getScadCompletions(multiLineScad, multiLineScad.length);
    const labels = new Set(all.map((i) => i.label));
    for (const expected of [
      "cube",
      "sphere",
      "cylinder",
      "linear_extrude",
      "translate",
      "difference",
      "hull",
      "projection",
      "text",
      "sin",
      "$fn",
      "$fa",
      "$fs",
      "$t",
      "mounting_plate",
      "compute_area",
      "bracket_width",
    ]) {
      assert.ok(labels.has(expected), `Expected completion for ${expected}`);
    }

    const dollarCode = "$f";
    const dollarItems = getScadCompletions(dollarCode, dollarCode.length);
    assert.ok(dollarItems.some((i) => i.label === "$fn"));
    assert.ok(dollarItems.some((i) => i.label === "$fa"));
    assert.ok(dollarItems.some((i) => i.label === "$fs"));
  });

  test("getScadSignatureHelp resolves built-in and user module/function signatures", () => {
    const builtInCall = "cylinder(h = 10, r";
    const builtInSig = getScadSignatureHelp(builtInCall, builtInCall.length);
    assert.ok(builtInSig, "Should return signature help for cylinder");
    assert.ok(builtInSig.signatures[0]!.label.startsWith("cylinder("));
    assert.equal(builtInSig.activeParameter, 1);

    const userCallOffset = multiLineScad.lastIndexOf("thickness = 6") + 4;
    const userSig = getScadSignatureHelp(multiLineScad, userCallOffset);
    assert.ok(userSig, "Should return signature help for user module mounting_plate");
    assert.ok(userSig.signatures[0]!.label.includes("mounting_plate"));
    assert.equal(userSig.activeParameter, 1);
  });

  test("formatScadDocument produces clean 2-space brace indentation", () => {
    const messy = `module box(s=10){
// comment
difference(){
cube([s,s,s]);
translate([2,2,0]){
cylinder(h=s+2,r=2);
}
}
}`;
    const formatted = formatScadDocument(messy);
    assert.equal(
      formatted,
      [
        "module box(s=10) {",
        "  // comment",
        "  difference() {",
        "    cube([s,s,s]);",
        "    translate([2,2,0]) {",
        "      cylinder(h=s+2,r=2);",
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });

  test("getScadCodeActions produces quickfixes for K10xx lint diagnostics", async () => {
    const buggy = `
$fn = -4;
x = unknown_var + missing_fn(1);
missing_mod();
cube([-5, 10, 10]);
sphere(r = -2);
union() {
  cube([10, 10, 10]);
  circle(r = 5);
}
`;
    const diags = await lintScad(buggy);
    const actions = getScadCodeActions(buggy, diags, "file:///buggy.scad");
    assert.ok(
      actions.some((a) => a.title.includes("unknown_var")),
      "Should offer K1001 variable declaration quickfix",
    );
    assert.ok(
      actions.some((a) => a.title.includes("missing_fn")),
      "Should offer K1002 function stub quickfix",
    );
    assert.ok(
      actions.some((a) => a.title.includes("missing_mod")),
      "Should offer K1003 module stub quickfix",
    );
    assert.ok(
      actions.some((a) => a.title.includes("dimension")),
      "Should offer K1005 dimension fix",
    );
    assert.ok(
      actions.some((a) => a.title.includes("linear_extrude")),
      "Should offer K1009 2D/3D wrap fix",
    );
    assert.ok(
      actions.some((a) => a.title.includes("$fn")),
      "Should offer K1010 facet parameter fix",
    );
    assert.ok(
      actions.some((a) => a.title.includes("radius")),
      "Should offer K1013 radius fix",
    );
  });

  test("computeScadSemanticTokensData emits valid delta-encoded token tuples", () => {
    const data = computeScadSemanticTokensData(multiLineScad);
    assert.ok(data.length > 0 && data.length % 5 === 0, "Semantic tokens data must be non-empty multiples of 5");
    for (let i = 0; i < data.length; i += 5) {
      assert.ok(data[i]! >= 0, "deltaLine must be non-negative");
      assert.ok(data[i + 1]! >= 0, "deltaChar must be non-negative");
      assert.ok(data[i + 2]! > 0, "token length must be positive");
      assert.ok(data[i + 3]! >= 0 && data[i + 3]! <= 11, "token type index must be within legend bounds");
    }
  });

  test("projection(cut = true) slices actual mesh triangles at Z=0 instead of using raw AABB", async () => {
    // 1. 45-degree rotated 10x10x10 cube centered at origin:
    //    True Z=0 cross-section is a rotated diamond of area 100, whereas raw AABB would have area ~200!
    const rotatedSlice = await compileScadToSolid(`
      projection(cut = true)
        rotate([0, 0, 45])
          cube([10, 10, 10], center = true);
    `);
    assert.ok(rotatedSlice, "Rotated centered cube must produce non-null Z=0 slice");
    const rotMesh = ManifoldWorker.evaluateSolid(rotatedSlice);
    const rotArea = computeMeshXYArea(rotMesh);
    assert.ok(
      rotArea > 95 && rotArea < 105,
      `Expected diamond cross-section area ~100 (not AABB ~200), got ${rotArea.toFixed(2)}`,
    );

    // 2. Sphere r=10 centered at Z=0: cross-section at Z=0 is circle of area pi*10^2 ≈ 314 (not AABB 400)
    const sphereSlice = await compileScadToSolid(`
      projection(cut = true)
        sphere(r = 10, $fn = 32);
    `);
    assert.ok(sphereSlice, "Centered sphere must produce circular Z=0 slice");
    const sphMesh = ManifoldWorker.evaluateSolid(sphereSlice);
    const sphArea = computeMeshXYArea(sphMesh);
    assert.ok(
      sphArea > 290 && sphArea < 325,
      `Expected circular cross-section area ~314 (not AABB 400), got ${sphArea.toFixed(2)}`,
    );

    // 3. Solid strictly above Z=0 produces empty (null) slice
    const emptySlice = await compileScadToSolid(`
      projection(cut = true)
        translate([0, 0, 20])
          cube([10, 10, 10]);
    `);
    assert.equal(emptySlice, null, "Solid not crossing Z=0 should produce null slice");
  });

  test("projection(cut = false) projects mesh vertices to real XY outline (not AABB)", async () => {
    const projectedDiamond = await compileScadToSolid(`
      projection(cut = false)
        rotate([0, 0, 45])
          cube([10, 10, 10], center = true);
    `);
    assert.ok(projectedDiamond, "projection(cut=false) should produce a solid");
    const mesh = ManifoldWorker.evaluateSolid(projectedDiamond);
    const area = computeMeshXYArea(mesh);
    assert.ok(
      area > 95 && area < 105,
      `Expected projected diamond outline area ~100 (not raw AABB ~200), got ${area.toFixed(2)}`,
    );
  });

  test("text() generates vector stroke glyphs rather than solid rectangular character boxes", async () => {
    const textSolid = await compileScadToSolid(`
      linear_extrude(height = 4)
        text("A1!", size = 10, halign = "center", valign = "center");
    `);
    assert.ok(textSolid, "text() should evaluate to a valid Solid");
    const mesh = ManifoldWorker.evaluateSolid(textSolid);
    assert.ok(mesh.indices.length > 36, "Vector stroke glyphs should produce multi-stroke triangulated mesh");
    const bbox = computeSolidAABB(textSolid);
    assert.ok(
      bbox.max[2] - bbox.min[2] > 3.5 && bbox.max[2] - bbox.min[2] < 4.5,
      "linear_extrude height should apply to text strokes",
    );
    assert.ok(Math.abs((bbox.min[0] + bbox.max[0]) / 2) < 1.5, "halign='center' should center text horizontally");

    // Verify stroke area is significantly smaller than solid bounding box of a character (e.g. 'O' is hollow!)
    const hollowO = await compileScadToSolid(`text("O", size = 10);`);
    assert.ok(hollowO, "Single glyph 'O' should evaluate");
    const oMesh = ManifoldWorker.evaluateSolid(hollowO);
    const oBox = computeSolidAABB(hollowO);
    const oBoxArea = (oBox.max[0] - oBox.min[0]) * (oBox.max[1] - oBox.min[1]);
    const oStrokeArea = computeMeshXYArea(oMesh);
    assert.ok(
      oStrokeArea > 5 && oStrokeArea < oBoxArea * 0.75,
      `Glyph 'O' stroke area (${oStrokeArea.toFixed(1)}) should be hollow and strictly less than solid box area (${oBoxArea.toFixed(1)})`,
    );
  });
});
