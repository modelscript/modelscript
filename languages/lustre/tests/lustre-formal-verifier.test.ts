// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractLustreKernelSpec, validateLustre, verifyLustreModule } from "../src/index.js";

describe("@modelscript/lustre — CHC / Spacer Invariant & Safety Verifier", () => {
  it("proves bounded counter --%PROPERTY inductive via ChcLowering + SpacerEngine", () => {
    const safeCounter = `
node BoundedCounter(tick: bool) returns (c: int);
let
  c = 0 -> if pre(c) < 10 then pre(c) + 1 else 10;
  --%PROPERTY c >= 0 and c <= 10;
tel
`;
    const res = verifyLustreModule(safeCounter);
    assert.strictEqual(
      res.verified,
      true,
      `Expected verified=true, got diagnostics: ${JSON.stringify(res.diagnostics)}`,
    );
    assert.strictEqual(res.nodesChecked, 1);
    assert.ok(res.propertiesProved >= 1);
    assert.strictEqual(res.diagnostics.length, 0);
    assert.ok(res.invariants["BoundedCounter"] && res.invariants["BoundedCounter"].length > 0);
  });

  it("proves clamped integrator --%PROPERTY inductive and supports observer variables", () => {
    const clampedIntegrator = `
node ClampedIntegrator(u: real) returns (y: real);
var
  raw: real;
  ok: bool;
let
  raw = 0.0 -> (pre(y) + u);
  y = if raw > 10.0 then 10.0 else if raw < -10.0 then -10.0 else raw;
  assert u >= -2.0 and u <= 2.0;
  ok = (y >= -10.0) and (y <= 10.0);
  --%PROPERTY ok;
tel
`;
    const res = verifyLustreModule(clampedIntegrator);
    assert.strictEqual(
      res.verified,
      true,
      `Expected verified=true, got diagnostics: ${JSON.stringify(res.diagnostics)}`,
    );
    assert.ok(res.propertiesProved >= 1);
    assert.strictEqual(res.diagnostics.length, 0);
    assert.ok(res.invariants["ClampedIntegrator"] && res.invariants["ClampedIntegrator"].length > 0);
  });

  it("refutes violated --%PROPERTY with concrete multi-step counterexample (LUSTRE_PROPERTY_VIOLATION)", () => {
    const unsafeCounter = `
node UnsafeCounter(reset: bool) returns (c: int);
let
  c = 0 -> if reset then 0 else pre(c) + 1;
  --%PROPERTY c <= 3;
tel
`;
    const res = verifyLustreModule(unsafeCounter);
    assert.strictEqual(res.verified, false);
    const diag = res.diagnostics.find((d) => d.code === "LUSTRE_PROPERTY_VIOLATION");
    assert.ok(diag, `Expected LUSTRE_PROPERTY_VIOLATION, got: ${JSON.stringify(res.diagnostics)}`);
    assert.strictEqual(diag.severity, "error");
    assert.strictEqual(diag.nodeName, "UnsafeCounter");
    assert.strictEqual(diag.line, 5);
    assert.strictEqual(diag.column, 15);
    assert.strictEqual(diag.endLine, 5);
    assert.strictEqual(diag.endColumn, 21);
    assert.ok(diag.startOffset !== undefined && diag.endOffset !== undefined && diag.endOffset > diag.startOffset);
    assert.strictEqual(unsafeCounter.slice(diag.startOffset, diag.endOffset), "c <= 3");
    assert.ok(Array.isArray(diag.counterexample) && diag.counterexample.length >= 2);
    const lastStep = diag.counterexample[diag.counterexample.length - 1];
    assert.ok(
      lastStep && (lastStep["c"] ?? 0) > 3,
      `Expected c > 3 in final counterexample step, got ${JSON.stringify(lastStep)}`,
    );
  });

  it("detects reachable division by zero (LUSTRE_DIV_BY_ZERO) and certifies safe division", () => {
    const unsafeDiv = `
node DivRamp(x: real) returns (y: real);
var
  d: real;
let
  d = 0.0 -> pre(d) + 1.0;
  y = x / (d - 2.0);
tel
`;
    const badRes = verifyLustreModule(unsafeDiv);
    assert.strictEqual(badRes.verified, false);
    const divDiag = badRes.diagnostics.find((d) => d.code === "LUSTRE_DIV_BY_ZERO");
    assert.ok(divDiag, `Expected LUSTRE_DIV_BY_ZERO, got: ${JSON.stringify(badRes.diagnostics)}`);
    assert.strictEqual(divDiag.nodeName, "DivRamp");
    assert.strictEqual(divDiag.line, 7);
    assert.strictEqual(divDiag.endLine, 7);
    assert.ok(divDiag.column !== undefined && divDiag.endColumn !== undefined && divDiag.endColumn > divDiag.column);
    assert.ok(
      divDiag.startOffset !== undefined && divDiag.endOffset !== undefined && divDiag.endOffset > divDiag.startOffset,
    );
    assert.ok(
      unsafeDiv.slice(divDiag.startOffset, divDiag.endOffset).startsWith("x / (d - 2.0"),
      `Unexpected division span slice: ${unsafeDiv.slice(divDiag.startOffset, divDiag.endOffset)}`,
    );
    assert.ok(Array.isArray(divDiag.counterexample) && divDiag.counterexample.length >= 2);

    const safeDiv = `
node SafeDiv(x: real) returns (y: real);
var
  d: real;
let
  d = 1.0 -> pre(d) + 1.0;
  y = x / d;
tel
`;
    const goodRes = verifyLustreModule(safeDiv);
    assert.strictEqual(
      goodRes.verified,
      true,
      `Expected SafeDiv verified=true, got: ${JSON.stringify(goodRes.diagnostics)}`,
    );
    assert.strictEqual(goodRes.diagnostics.length, 0);

    const guardedDiv = `
node GuardedDiv(x, d: real) returns (y: real);
let
  y = if d <> 0.0 then x / d else 0.0;
tel
`;
    const guardedRes = verifyLustreModule(guardedDiv);
    assert.strictEqual(
      guardedRes.verified,
      true,
      `Expected GuardedDiv verified=true, got: ${JSON.stringify(guardedRes.diagnostics)}`,
    );
  });

  it("extracts algebraic and stateful kernel specs via extractLustreKernelSpec", () => {
    const statelessSrc = `
function GainOffset(x, k: real) returns (y: real);
var
  scaled: real;
let
  scaled = k * x;
  y = scaled + 1.5;
  assert x >= -10.0 and x <= 10.0;
tel
`;
    const statelessSpec = extractLustreKernelSpec(statelessSrc);
    assert.deepStrictEqual(statelessSpec.inputs, ["x", "k"]);
    assert.ok(statelessSpec.outputExpr.includes("k") && statelessSpec.outputExpr.includes("1.5"));
    assert.strictEqual(statelessSpec.stateVar, undefined);
    assert.strictEqual(statelessSpec.nextExpr, undefined);
    assert.ok(statelessSpec.assumptions && statelessSpec.assumptions.length === 2);

    const statefulSrc = `
node DiscretePI(err, dt: real) returns (u: real);
var
  acc: real;
let
  acc = 0.0 -> (pre(acc) + err * dt);
  u = 0.2 * acc + 0.5 * err;
  assert dt > 0.0;
tel
`;
    const statefulSpec = extractLustreKernelSpec(statefulSrc);
    assert.deepStrictEqual(statefulSpec.inputs, ["err", "dt"]);
    assert.strictEqual(statefulSpec.stateVar, "acc");
    assert.ok(statefulSpec.nextExpr && statefulSpec.nextExpr.includes("acc") && statefulSpec.nextExpr.includes("dt"));
    assert.ok(statefulSpec.outputExpr.includes("acc") && statefulSpec.outputExpr.includes("err"));
    assert.deepStrictEqual(statefulSpec.assumptions, ["(dt > 0)"]);
  });

  it("surfaces formal CHC diagnostics cleanly in live LSP validateLustre", () => {
    const badProgram = `
node LspCheck(x: real) returns (y, z: real);
let
  y = 0.0 -> pre(y) + 1.0;
  z = x / (y - 1.0);
  --%PROPERTY y <= 2.0;
tel
`;
    const lspDiags = validateLustre(badProgram);
    assert.ok(lspDiags.some((d) => d.code === "LUSTRE_PROPERTY_VIOLATION" && d.source === "modelscript-lustre"));
    assert.ok(lspDiags.some((d) => d.code === "LUSTRE_DIV_BY_ZERO" && d.source === "modelscript-lustre"));

    const safeProgram = `
node SafeLsp(x: real) returns (y: real);
let
  y = 1.0 -> pre(y) + 1.0;
  --%PROPERTY y >= 1.0;
tel
`;
    const cleanDiags = validateLustre(safeProgram);
    assert.strictEqual(cleanDiags.length, 0, `Expected 0 diagnostics, got: ${JSON.stringify(cleanDiags)}`);
  });
});
