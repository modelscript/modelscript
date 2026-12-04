// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createWasmParser } from "../src-gen/bindings.js";
import { ScadEvaluator } from "../src/evaluator.js";
import { lintScadCst } from "../src/linter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const _tablesPath = path.join(__dirname, "../dist/parser.tables.bin");
const wasmPath = fs.existsSync(_tablesPath) ? _tablesPath : path.join(__dirname, "../dist/parser.wasm");

describe("@modelscript/scad: lintScadCst semantic linter & narrow ranges", async () => {
  const wasmBytes = fs.readFileSync(wasmPath);
  const { parser } = await createWasmParser(wasmBytes);

  function lint(src: string) {
    const tree = parser.parse(src);
    return lintScadCst(tree.rootNode, src);
  }

  it("reports zero diagnostics on valid OpenSCAD models with hoisted modules/functions", () => {
    const src = `
arm_length = 200;
$fn = 32;

tag_port("hub", "fixed_support")
  motor_mount(dia = 28);

cube([arm_length, 20, 10])
  .fillet(2.0)
  .translate([10, 0, 0]);

module motor_mount(dia = 28, h = half(24)) {
  difference() {
    cylinder(r = dia / 2 + 4, h = h);
    cylinder(r = dia / 2, h = h + 2);
  }
}

function half(x) = x / 2;
`;
    const diags = lint(src);
    assert.strictEqual(diags.length, 0, `Expected 0 diagnostics, got: ${JSON.stringify(diags)}`);
  });

  it("underlines only the offending identifier for undefined variables, modules, functions, and methods", () => {
    const src = `x = missing_var + 10;
y = unknown_fn(x);
unknown_mod(10);
cube([10, 10, 10]).bad_method(5);
`;
    const diags = lint(src);
    const varDiag = diags.find((d) => d.code === "SCAD_UNDEFINED_VARIABLE");
    assert.ok(varDiag, "Expected SCAD_UNDEFINED_VARIABLE");
    assert.strictEqual(src.slice(varDiag.startOffset, varDiag.endOffset), "missing_var");

    const fnDiag = diags.find((d) => d.code === "SCAD_UNDEFINED_FUNCTION");
    assert.ok(fnDiag, "Expected SCAD_UNDEFINED_FUNCTION");
    assert.strictEqual(src.slice(fnDiag.startOffset, fnDiag.endOffset), "unknown_fn");

    const modDiag = diags.find((d) => d.code === "SCAD_UNDEFINED_MODULE");
    assert.ok(modDiag, "Expected SCAD_UNDEFINED_MODULE");
    assert.strictEqual(src.slice(modDiag.startOffset, modDiag.endOffset), "unknown_mod");

    const methodDiag = diags.find((d) => d.code === "SCAD_UNKNOWN_METHOD");
    assert.ok(methodDiag, "Expected SCAD_UNKNOWN_METHOD");
    assert.strictEqual(src.slice(methodDiag.startOffset, methodDiag.endOffset), "bad_method");
  });

  it("underlines only the duplicate declaration name or parameter name", () => {
    const src = `width = 10;
width = 20;
module bracket(a, a) {
  cube([a, 10, 10]);
}
module bracket(b) {
  sphere(r = b);
}
`;
    const diags = lint(src);
    const dupDiags = diags.filter((d) => d.code === "SCAD_DUPLICATE_DECLARATION");
    assert.strictEqual(dupDiags.length, 3);
    assert.strictEqual(src.slice(dupDiags[0]!.startOffset, dupDiags[0]!.endOffset), "width");
    assert.strictEqual(dupDiags[0]!.line, 2);
    assert.strictEqual(src.slice(dupDiags[1]!.startOffset, dupDiags[1]!.endOffset), "a");
    assert.strictEqual(src.slice(dupDiags[2]!.startOffset, dupDiags[2]!.endOffset), "bracket");
    assert.strictEqual(dupDiags[2]!.line, 6);
  });

  it("underlines only the offending vector element or argument expression on non-positive dimensions", () => {
    const src = `cube([10, -5, 20]);
cylinder(h = 10, r = 0);
sphere(r = -3).fillet(-1);
`;
    const diags = lint(src);
    const dimDiags = diags.filter((d) => d.code === "SCAD_INVALID_DIMENSION");
    assert.strictEqual(dimDiags.length, 4);
    assert.strictEqual(src.slice(dimDiags[0]!.startOffset, dimDiags[0]!.endOffset), "-5");
    assert.strictEqual(src.slice(dimDiags[1]!.startOffset, dimDiags[1]!.endOffset), "0");
    assert.strictEqual(src.slice(dimDiags[2]!.startOffset, dimDiags[2]!.endOffset), "-3");
    assert.strictEqual(src.slice(dimDiags[3]!.startOffset, dimDiags[3]!.endOffset), "-1");
  });

  it("detects user-defined call arity errors, unknown named parameters, and division by zero with narrow ranges", () => {
    const src = `module hole(d, depth = 10) {
  cylinder(d = d, h = depth);
}
hole(5, 10, 99);
hole(d = 5, bogus_param = 12);
hole();
ratio = 100 / (5 - 5);
`;
    const diags = lint(src);
    const excessDiag = diags.find((d) => d.code === "SCAD_ARGUMENT_COUNT" && d.severity === "error");
    assert.ok(excessDiag, "Expected excess argument error");
    assert.strictEqual(src.slice(excessDiag.startOffset, excessDiag.endOffset), "99");

    const unknownParam = diags.find((d) => d.code === "SCAD_UNKNOWN_PARAMETER");
    assert.ok(unknownParam, "Expected unknown parameter error");
    assert.strictEqual(src.slice(unknownParam.startOffset, unknownParam.endOffset), "bogus_param");

    const missingParam = diags.find((d) => d.code === "SCAD_ARGUMENT_COUNT" && d.severity === "warning");
    assert.ok(missingParam, "Expected missing required parameter warning");
    assert.strictEqual(src.slice(missingParam.startOffset, missingParam.endOffset), "hole");

    const divZero = diags.find((d) => d.code === "SCAD_DIVISION_BY_ZERO");
    assert.ok(divZero, "Expected division by zero error");
    assert.strictEqual(src.slice(divZero.startOffset, divZero.endOffset), "(5 - 5)");
  });

  it("K1009–K1013: detects mixed 2D/3D booleans, invalid facet parameters, collinear polygons, unresolved includes, and non-positive radii", () => {
    const src = `include <missing_library.scad>
$fn = 0;
polygon(points = [[0, 0], [1, 1], [2, 2]]);
union() {
  circle(r = 5);
  cube([10, 10, 10]);
}
sphere(r = -2, $fa = -5);
`;
    const diags = lint(src);

    const k1009 = diags.find((d) => d.code === "SCAD_MIXED_2D_3D_BOOLEAN");
    assert.ok(k1009, "Expected K1009 SCAD_MIXED_2D_3D_BOOLEAN");
    assert.strictEqual(k1009.standardCode, "K1009");
    assert.ok(k1009.message.includes("circle") && k1009.message.includes("cube"));

    const k1010 = diags.filter((d) => d.code === "SCAD_INVALID_FACET_PARAMETER");
    assert.strictEqual(k1010.length, 2, "Expected K1010 on both $fn = 0 and $fa = -5");
    assert.strictEqual(k1010[0]!.standardCode, "K1010");

    const k1011 = diags.find((d) => d.code === "SCAD_COLLINEAR_POLYGON_VERTICES");
    assert.ok(k1011, "Expected K1011 SCAD_COLLINEAR_POLYGON_VERTICES");
    assert.strictEqual(k1011.standardCode, "K1011");

    const k1012 = diags.find((d) => d.code === "SCAD_UNRESOLVED_USE_INCLUDE");
    assert.ok(k1012, "Expected K1012 SCAD_UNRESOLVED_USE_INCLUDE");
    assert.strictEqual(k1012.standardCode, "K1012");
    assert.ok(k1012.message.includes("missing_library.scad"));

    const k1013 = diags.find((d) => d.code === "SCAD_NON_POSITIVE_RADIUS");
    assert.ok(k1013, "Expected K1013 SCAD_NON_POSITIVE_RADIUS");
    assert.strictEqual(k1013.standardCode, "K1013");
    assert.ok(k1013.message.includes("sphere"));
  });

  it("supports multi-variable for loops and list comprehensions in parser, linter, and evaluator", () => {
    const src = `
$fn = 12;
module rounded_box(sx, sy, sz, r) {
  hx = max(0.5, sx / 2 - r);
  hy = max(0.5, sy / 2 - r);
  hz = max(0.5, sz / 2 - r);
  hull() {
    for (x = [-hx, hx], y = [-hy, hy], z = [-hz, hz]) {
      translate([x, y, z]) sphere(r = r);
    }
  }
}
pts = [for (i = [0, 1], j = [0, 1]) i + j];
rounded_box(20, 16, 10, 2);
`;
    const tree = parser.parse(src);
    const hasErr =
      typeof tree.rootNode.hasError === "function" ? tree.rootNode.hasError() : Boolean(tree.rootNode.hasError);
    assert.strictEqual(hasErr, false, "Expected zero syntax errors on multi-variable for loop");

    const diags = lintScadCst(tree.rootNode, src);
    assert.deepStrictEqual(diags, [], "Expected zero lint diagnostics on multi-variable for loop");

    const evaluator = new ScadEvaluator();
    const parts = evaluator.evaluateParts(tree.rootNode);
    assert.strictEqual(parts.length, 1, "Expected evaluated solid from rounded_box");
    const pts = evaluator.getVariables()["pts"] as number[];
    assert.deepStrictEqual(pts, [0, 1, 1, 2], "Expected Cartesian product list comprehension");
  });
});
