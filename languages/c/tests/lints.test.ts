// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { lintC, lintCWorkspace } from "../src/lints/index.js";

describe("@modelscript/c Static Linter Suite (M8401–M8410)", () => {
  test("M8401: flags uninitialized local variable read", () => {
    const src = `
double a;
double b = a + 5.0;
`;
    const diags = lintC(src);
    const m = diags.find((d) => d.code === 8401);
    assert.ok(m, "Should report M8401 for uninitialized variable read");
    assert.ok(m.message.includes("'a'"));
  });

  test("M8402: flags constant division or modulo by zero", () => {
    const src = `
double x = 10.0 / 0.0;
`;
    const diags = lintC(src);
    const m = diags.find((d) => d.code === 8402);
    assert.ok(m, "Should report M8402 for constant division by zero");
  });

  test("M8403: flags static array subscript out of bounds", () => {
    const src = `
double arr[4];
arr[4] = 12.0;
`;
    const diags = lintC(src);
    const m = diags.find((d) => d.code === 8403);
    assert.ok(m, "Should report M8403 for index 4 >= bound 4");
    assert.ok(m.message.includes("'arr[4]'"));
  });

  test("M8404: flags unreachable dead code after return or break", () => {
    const src = `
double compute(double x) {
  return x * 2.0;
  x = x + 1.0;
}
`;
    const diags = lintC(src);
    const m = diags.find((d) => d.code === 8404);
    assert.ok(m, "Should report M8404 for unreachable dead code");
  });

  test("M8405: flags accidental assignment in conditional expression", () => {
    const src = `
if (x = 5.0) {
  y = 10.0;
}
`;
    const diags = lintC(src);
    const m = diags.find((d) => d.code === 8405);
    assert.ok(m, "Should report M8405 for assignment in conditional");
  });

  test("M8406: flags procedural algebraic dependency cycle", () => {
    const src = `
x = y + 1.0;
y = x * 2.0;
`;
    const diags = lintC(src);
    const m = diags.find((d) => d.code === 8406);
    assert.ok(m, "Should report M8406 for algebraic dependency cycle");
  });

  test("M8407: flags null pointer dereference", () => {
    const src = `
double val = *NULL;
`;
    const diags = lintC(src);
    const m = diags.find((d) => d.code === 8407);
    assert.ok(m, "Should report M8407 for NULL pointer dereference");
  });

  test("M8408: flags function prototype signature mismatch", () => {
    const src = `
extern double filter(double u, double dt);

double filter(double u) {
  return u * 0.5;
}
`;
    const diags = lintC(src);
    const m = diags.find((d) => d.code === 8408);
    assert.ok(m, "Should report M8408 for prototype mismatch");
    assert.ok(m.message.includes("'filter'"));
  });

  test("M8409: flags missing return value in non-void function", () => {
    const src = `
double calculate(double u) {
  double y = u * 2.0;
}
`;
    const diags = lintC(src);
    const m = diags.find((d) => d.code === 8409);
    assert.ok(m, "Should report M8409 for missing return value");
    assert.ok(m.message.includes("'calculate'"));
  });

  test("M8410: flags implicit lossy conversion from float/double to int", () => {
    const src = `
int count = 12.34;
`;
    const diags = lintC(src);
    const m = diags.find((d) => d.code === 8410);
    assert.ok(m, "Should report M8410 for implicit lossy conversion");
  });

  test("ignores commented-out code inside multi-line /* ... */ comments while preserving line numbers", () => {
    const src = `/*
double x = 10.0 / 0.0;
if (a = 1) {
  double v = *NULL;
}
*/
double bad = 5.0 / 0.0;
`;
    const diags = lintC(src);
    assert.equal(diags.length, 1, `Expected only 1 diagnostic, got: ${JSON.stringify(diags)}`);
    assert.equal(diags[0]!.code, 8402);
    assert.equal(diags[0]!.line, 7);
  });

  test("M8404: multi-statement dead code after return produces single spanning diagnostic with unnecessary tag and relatedInformation", () => {
    const src = `
int compute(int x) {
  int y = x + 1;
  return y;
  int a = 10;
  int b = a + 20;
  return b;
}
`;
    const diags = lintC(src);
    const deadDiags = diags.filter((d) => d.code === 8404);
    assert.equal(deadDiags.length, 1, `Expected 1 spanning M8404 diagnostic, got: ${JSON.stringify(deadDiags)}`);

    const m = deadDiags[0]!;
    assert.equal(m.rule, "unreachable-code");
    assert.deepEqual(m.tags, ["unnecessary"]);
    assert.equal(m.line, 5);
    assert.equal(m.endLine, 7);
    assert.ok(m.startOffset !== undefined && m.endOffset !== undefined);
    const deadSlice = src.slice(m.startOffset, m.endOffset);
    assert.ok(deadSlice.startsWith("int a = 10;"), `Expected span to start at 'int a = 10;', got: ${deadSlice}`);
    assert.ok(deadSlice.endsWith("return b;"), `Expected span to end at 'return b;', got: ${deadSlice}`);

    assert.ok(m.relatedInformation && m.relatedInformation.length === 1, "Expected 1 relatedInformation entry");
    const rel = m.relatedInformation[0]!;
    assert.equal(rel.message, "Control flow terminated here.");
    assert.equal(rel.line, 4);
    assert.ok(rel.startOffset !== undefined && rel.endOffset !== undefined);
    assert.equal(src.slice(rel.startOffset, rel.endOffset), "return y;");
  });

  test("M8404: separate dead segments separated by a label emit separate spanning diagnostics", () => {
    const src = `
int branched(int x) {
  return x;
  x = 1;
  x = 2;
retry:
  goto retry;
  x = 3;
}
`;
    const diags = lintC(src).filter((d) => d.code === 8404);
    assert.equal(diags.length, 2, `Expected 2 dead segments, got: ${JSON.stringify(diags)}`);
    assert.equal(diags[0]!.line, 4);
    assert.equal(diags[0]!.endLine, 5);
    assert.equal(diags[0]!.relatedInformation?.[0]?.line, 3);
    assert.equal(diags[1]!.line, 8);
    assert.equal(diags[1]!.endLine, 8);
    assert.equal(diags[1]!.relatedInformation?.[0]?.line, 7);
  });

  test("M8413 & M8432: unused variable and unused static function carry unnecessary tag and identifier spans", () => {
    const src = `
static int helper(int v) {
  return v + 1;
}
int main_fn(int x) {
  int unused_var = 5;
  return x;
}
`;
    const diags = lintC(src);
    const unusedVar = diags.find((d) => d.code === 8413);
    assert.ok(unusedVar, "Expected M8413 unused variable");
    assert.equal(unusedVar.rule, "unused-variable");
    assert.deepEqual(unusedVar.tags, ["unnecessary"]);
    assert.ok(unusedVar.startOffset !== undefined && unusedVar.endOffset !== undefined);
    assert.equal(src.slice(unusedVar.startOffset, unusedVar.endOffset), "unused_var");
    assert.equal(unusedVar.line, 6);
    assert.equal(unusedVar.endLine, 6);

    const unusedFn = diags.find((d) => d.code === 8432);
    assert.ok(unusedFn, "Expected M8432 unused static function");
    assert.equal(unusedFn.rule, "unused-static-function");
    assert.deepEqual(unusedFn.tags, ["unnecessary"]);
    assert.ok(unusedFn.startOffset !== undefined && unusedFn.endOffset !== undefined);
    assert.equal(src.slice(unusedFn.startOffset, unusedFn.endOffset), "helper");
  });

  test("lintCWorkspace preserves endLine, endCol, offsets, tags, and relatedInformation", () => {
    const src = `
int foo(int x) {
  return x;
  int dead1 = 1;
  int dead2 = 2;
}
`;
    const wsDiags = lintCWorkspace({ "main.c": src }, "main.c");
    const dead = wsDiags.find((d) => d.code === "8404");
    assert.ok(dead, "Expected workspace M8404 diagnostic");
    assert.equal(dead.rule, "unreachable-code");
    assert.deepEqual(dead.tags, ["unnecessary"]);
    assert.equal(dead.line, 4);
    assert.equal(dead.endLine, 5);
    assert.ok(dead.startOffset !== undefined && dead.endOffset !== undefined);
    assert.ok(dead.range && dead.range.startLine === 4 && dead.range.endLine === 5);
    assert.equal(dead.relatedInformation?.[0]?.uri, "main.c");
    assert.equal(dead.relatedInformation?.[0]?.message, "Control flow terminated here.");
  });
});
