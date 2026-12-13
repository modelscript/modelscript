// SPDX-License-Identifier: AGPL-3.0-or-later

import { transpileQuery, validateLanguageQueries } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/modelica/parser";
import assert from "node:assert/strict";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getModelicaErrorCodeDef, ModelicaErrorCode } from "../src/errors.js";
import {
  modelicaPedanticAnnotationLints,
  runModelicaPedanticSotaLints,
  type PedanticCstNode,
} from "../src/lints/pedantic-annotations.js";

function expect(actual: unknown) {
  return {
    toBe: (expected: unknown) => assert.strictEqual(actual, expected),
    toEqual: (expected: unknown) => assert.deepStrictEqual(actual, expected),
    toBeDefined: () => assert.notStrictEqual(actual, undefined),
    toBeGreaterThan: (n: number) => assert.ok(typeof actual === "number" && actual > n, `${String(actual)} > ${n}`),
    toBeGreaterThanOrEqual: (n: number) =>
      assert.ok(typeof actual === "number" && actual >= n, `${String(actual)} >= ${n}`),
    toContain: (sub: unknown) => {
      if (typeof actual === "string") assert.ok(actual.includes(String(sub)), `${actual} contains ${String(sub)}`);
      else if (Array.isArray(actual)) assert.ok(actual.includes(sub), `array contains ${String(sub)}`);
      else assert.fail(`Unsupported toContain target: ${typeof actual}`);
    },
  };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const modelicaWasm = path.resolve(__dirname, "../dist/parser.wasm");

let parseToCst: ((src: string) => PedanticCstNode | null) | null = null;

before(async () => {
  const { parser } = await createWasmParser(modelicaWasm);
  parseToCst = (src: string) => {
    const tree = (parser as { parse: (s: string) => { rootNode?: PedanticCstNode } | null }).parse(src);
    return tree?.rootNode ?? null;
  };
});

function lintWithCst(source: string) {
  const cst = parseToCst ? parseToCst(source) : null;
  return runModelicaPedanticSotaLints(source, cst);
}

describe("Modelica SOTA Pedantic, Annotations & Physical Modeling Lints (M4160-M4169)", () => {
  it("exports allModelicaLints-compatible CompilerLint rules matching ModelicaErrorCode and passing AS transpiler validation", () => {
    const expectedCodes = [4160, 4161, 4162, 4163, 4164, 4165, 4166, 4167, 4168, 4169];
    const registeredCodes = Object.values(modelicaPedanticAnnotationLints).map((l) => l.code);
    for (const c of expectedCodes) {
      expect(registeredCodes).toContain(c);
    }

    for (const [key, lint] of Object.entries(modelicaPedanticAnnotationLints)) {
      const def = getModelicaErrorCodeDef(Number(lint.code));
      expect(def, `Missing ModelicaErrorCode for ${key}`).toBeDefined();
      expect(lint.severity).toBe(def!.severity);
      expect(Array.isArray(lint.nodes) && lint.nodes.length > 0).toBe(true);
      const dummy: any = { text: "testSym", asNumber: () => 1 };
      const msg = typeof lint.message === "function" ? lint.message(dummy, dummy, dummy, dummy) : lint.message;
      expect(msg.length).toBeGreaterThan(0);
    }

    const subsetDiags = validateLanguageQueries({ lints: modelicaPedanticAnnotationLints });
    expect(subsetDiags, `Expected 0 AS-subset violations, got ${JSON.stringify(subsetDiags)}`).toEqual([]);

    for (const [key, lint] of Object.entries(modelicaPedanticAnnotationLints)) {
      const res = transpileQuery(lint.query, { context: "lint" });
      expect(res.body.length, `Expected transpiled AssemblyScript body for ${key}`).toBeGreaterThan(0);
    }
  });

  it("M4160: detects missing 'each' on array component and spurious 'each' on scalar component", () => {
    const badSrc = `
model EachViolations
  Real arr[3](start = 1.0);
  Real s(each start = 2.0);
equation
  arr = {1.0, 2.0, 3.0};
  s = 2.0;
end EachViolations;
`;
    const diags = lintWithCst(badSrc).filter((d) => d.code === ModelicaErrorCode.EACH_PREFIX_VIOLATION.code);
    expect(diags.length).toBe(2);
    expect(diags.some((d) => d.message.includes("'arr'") && d.message.includes("requires 'each'"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'s'") && d.message.includes("not allowed on scalar"))).toBe(true);

    const goodSrc = `
model EachValid
  Real arr1[3](each start = 1.0);
  Real arr2[3](start = {1.0, 2.0, 3.0});
  Real arr3[3](start = fill(0.0, 3));
  Real s(start = 2.0);
equation
  arr1 = {1.0, 2.0, 3.0};
  arr2 = {1.0, 2.0, 3.0};
  arr3 = {0.0, 0.0, 0.0};
  s = 2.0;
end EachValid;
`;
    const cleanDiags = lintWithCst(goodSrc).filter((d) => d.code === 4160);
    expect(cleanDiags).toEqual([]);
  });

  it("M4161: detects parameter(fixed=false) without initial equation and fixed=true on bound algebraic variable", () => {
    const badSrc = `
model FixedConflict
  parameter Real p(fixed = false);
  Real x(start = 1.0);
  Real y(fixed = true) = 2.0 * x;
equation
  der(x) = -p * x;
end FixedConflict;
`;
    const diags = lintWithCst(badSrc).filter((d) => d.code === ModelicaErrorCode.FIXED_START_CONFLICT.code);
    expect(diags.length).toBe(2);
    expect(diags.some((d) => d.message.includes("'p'") && d.message.includes("initial equation"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'y'") && d.message.includes("binding equation"))).toBe(true);

    const goodSrc = `
model FixedValid
  parameter Real p(fixed = false, start = 1.0);
  parameter Real q(fixed = true) = 2.0;
  Real x(start = 1.0, fixed = true);
initial equation
  p * p = 4.0;
equation
  der(x) = -p * x + q;
end FixedValid;
`;
    const cleanDiags = lintWithCst(goodSrc).filter((d) => d.code === 4161);
    expect(cleanDiags).toEqual([]);
  });

  it("M4162: detects StateSelect.always on alias pairs and on parameter/constant/discrete variables", () => {
    const badSrc = `
model StateSelectBad
  parameter Real p(stateSelect = StateSelect.always) = 1.0;
  discrete Real d(stateSelect = StateSelect.always);
  Real x(stateSelect = StateSelect.always);
  Real y(stateSelect = StateSelect.always);
equation
  x = y;
  der(x) = -x;
  when sample(0, 0.1) then
    d = x;
  end when;
end StateSelectBad;
`;
    const diags = lintWithCst(badSrc).filter((d) => d.code === ModelicaErrorCode.STATESELECT_CONFLICT.code);
    expect(diags.length).toBe(3);
    expect(diags.some((d) => d.message.includes("'p'"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'d'"))).toBe(true);
    expect(diags.some((d) => d.message.includes("alias equation"))).toBe(true);

    const goodSrc = `
model StateSelectGood
  Real x(stateSelect = StateSelect.always);
  Real y(stateSelect = StateSelect.prefer);
equation
  x = y;
  der(x) = -x;
end StateSelectGood;
`;
    const cleanDiags = lintWithCst(goodSrc).filter((d) => d.code === 4162);
    expect(cleanDiags).toEqual([]);
  });

  it("M4163: detects deprecated Hide, Window, CoordinateSystem missing extent, and legacy Dymola annotations", () => {
    const badSrc = `
model DeprecatedAnns
  Real x annotation(Hide = true);
  Real y annotation(__Dymola_selections = true);
equation
  x = 1.0;
  y = 2.0;
  annotation(
    Window(x = 0, y = 0, width = 100, height = 100),
    Icon(CoordinateSystem(preserveAspectRatio = false)),
    Dymola(version = 2020)
  );
end DeprecatedAnns;
`;
    const diags = lintWithCst(badSrc).filter((d) => d.code === ModelicaErrorCode.DEPRECATED_ANNOTATION.code);
    expect(diags.length).toBe(5);
    expect(diags.some((d) => d.message.includes("'Hide'") && d.message.includes("'HideResult = true'"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'Window'"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'CoordinateSystem'"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'__Dymola_selections'"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'Dymola'"))).toBe(true);

    const goodSrc = `
model ModernAnns
  Real x annotation(HideResult = true);
equation
  x = 1.0;
  annotation(
    Icon(coordinateSystem(preserveAspectRatio = false)),
    Diagram(coordinateSystem(extent = {{-100, -100}, {100, 100}}))
  );
end ModernAnns;
`;
    const cleanDiags = lintWithCst(goodSrc).filter((d) => d.code === 4163);
    expect(cleanDiags).toEqual([]);
  });

  it("M4164: validates extent matrices, Dialog(enable), Inline/LateInline/smoothOrder, choicesAllMatching, and Evaluate", () => {
    const badSrc = `
package SchemaChecks
  model Base
    Real v;
  end Base;

  model BadSchema
    parameter Real k = 1.0;
    Real x annotation(Evaluate = true);
    Base b1 annotation(Placement(transformation(extent = {{10, 10}, {10, 20}})));
    Base b2 annotation(Placement(transformation(extent = {{50, 50}, {10, 10}})));
    Base b3 annotation(Placement(transformation(extent = {{"a", 0}, {10, 10}})));
    parameter Real g = 2.0 annotation(Dialog(enable = x > 0.0));
    Base sub annotation(choicesAllMatching = true);
  equation
    x = k;
    annotation(
      Inline = true,
      LateInline = true,
      smoothOrder = 2,
      Icon(coordinateSystem(extent = {{100, 100}, {-100, -100}}))
    );
  end BadSchema;
end SchemaChecks;
`;
    const diags = lintWithCst(badSrc).filter((d) => d.code === ModelicaErrorCode.INVALID_ANNOTATION_SCHEMA.code);
    expect(diags.some((d) => d.message.includes("'Evaluate'"))).toBe(true);
    expect(diags.some((d) => d.message.includes("degenerate extent"))).toBe(true);
    expect(diags.some((d) => d.message.includes("inverted extent"))).toBe(true);
    expect(diags.some((d) => d.message.includes("non-numeric extent"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'Dialog'"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'choicesAllMatching'"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'Inline'"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'LateInline'"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'smoothOrder'"))).toBe(true);

    const goodSrc = `
package GoodSchemaPkg
  partial model Base
    Real v;
  end Base;

  model Impl
    extends Base;
  equation
    v = 1.0;
  end Impl;

  function smoothStep
    input Real u;
    output Real y;
  algorithm
    y := u * u;
    annotation(Inline = true, smoothOrder = 2);
  end smoothStep;

  model ValidModel
    parameter Boolean enableG = true;
    parameter Real k = 1.0 annotation(Evaluate = true);
    parameter Real g = 2.0 annotation(Dialog(enable = enableG));
    replaceable Impl sub constrainedby Base annotation(choicesAllMatching = true);
    Impl b1 annotation(Placement(transformation(extent = {{-10, -10}, {10, 10}})));
  equation
    b1.v = k + g + smoothStep(1.0);
    annotation(Icon(coordinateSystem(extent = {{-100, -100}, {100, 100}})));
  end ValidModel;
end GoodSchemaPkg;
`;
    const cleanDiags = lintWithCst(goodSrc).filter((d) => d.code === 4164);
    expect(cleanDiags).toEqual([]);
  });

  it("M4165: detects over-determined connectors/equalityConstraint missing Connections.branch/root/potentialRoot", () => {
    const badSrc = `
package MultiBodyTest
  connector Frame
    Real r[3];
    Real R[3, 3];
    function equalityConstraint
      input Real R1[3, 3];
      input Real R2[3, 3];
      output Real residue[3];
    algorithm
      residue := {0, 0, 0};
    end equalityConstraint;
  end Frame;

  model BadKinematicLoop
    Frame frame_a;
    Frame frame_b;
  equation
    connect(frame_a, frame_b);
  end BadKinematicLoop;

  model GoodKinematicLoop
    Frame frame_a;
    Frame frame_b;
  equation
    connect(frame_a, frame_b);
    Connections.branch(frame_a.R, frame_b.R);
  end GoodKinematicLoop;
end MultiBodyTest;
`;
    const diags = lintWithCst(badSrc).filter((d) => d.code === ModelicaErrorCode.OVERDETERMINED_CONNECTOR_GRAPH.code);
    expect(diags.length).toBe(1);
    expect(diags[0]!.message).toContain("'BadKinematicLoop'");
  });

  it("M4166: detects connected expandable connector signals accessed with conflicting types or SI units", () => {
    const badUnitSrc = `
package BusMismatchPkg
  expandable connector ControlBus
  end ControlBus;

  model Plant
    ControlBus bus1;
    ControlBus bus2;
    Real v_src(unit = "V");
    Real i_dst(unit = "A");
    Boolean flag;
  equation
    connect(bus1, bus2);
    bus1.drive = v_src;
    bus2.drive = i_dst;
    bus1.mode = flag;
    bus2.mode = 3.14;
  end Plant;
end BusMismatchPkg;
`;
    const diags = lintWithCst(badUnitSrc).filter(
      (d) => d.code === ModelicaErrorCode.EXPANDABLE_CONNECTOR_MISMATCH.code,
    );
    expect(diags.length).toBe(2);
    expect(diags.some((d) => d.message.includes("'drive'") && d.message.includes("SI units"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'mode'") && d.message.includes("conflicting types"))).toBe(true);

    const goodSrc = `
package BusOkPkg
  expandable connector ControlBus
  end ControlBus;

  model PlantOk
    ControlBus bus1;
    ControlBus bus2;
    Real v1(unit = "V");
    Real v2(unit = "V");
  equation
    connect(bus1, bus2);
    bus1.voltage = v1;
    bus2.voltage = v2;
  end PlantOk;
end BusOkPkg;
`;
    const cleanDiags = lintWithCst(goodSrc).filter((d) => d.code === 4166);
    expect(cleanDiags).toEqual([]);
  });

  it("M4167: reuses homotopy-synthesis to emit informational homotopy hints and skips existing homotopy()", () => {
    const src = `
model NonlinearInit
  Real T(start = 300);
  Real Q;
  Real v(start = 0.7);
  Real i;
  Real x;
  parameter Real sigma = 5.67e-8;
  parameter Real Is = 1e-12;
  parameter Real Vt = 0.026;
equation
  Q = sigma * T^4;
  i = Is * (exp(v / Vt) - 1.0);
  x = homotopy(x^2, 2.0 * x - 1.0);
end NonlinearInit;
`;
    const diags = lintWithCst(src).filter((d) => d.code === ModelicaErrorCode.MISSING_HOMOTOPY_HINT.code);
    expect(diags.length).toBe(2);
    expect(diags.every((d) => d.severity === "info")).toBe(true);
    expect(diags.some((d) => d.message.includes("homotopy(T^4"))).toBe(true);
    expect(diags.some((d) => d.message.includes("homotopy(exp(v / Vt)"))).toBe(true);
  });

  it("M4168: detects edge()/change() on continuous Real and discontinuous if lacking noEvent()", () => {
    const badSrc = `
model ChatteringHazards
  Real x(start = 0.0);
  Real y;
  Boolean b;
equation
  der(x) = 1.0 - x;
  y = if x > 0.5 then 1.0 else -1.0;
  when edge(x) then
    b = true;
  end when;
  when change(x) then
    b = false;
  end when;
end ChatteringHazards;
`;
    const diags = lintWithCst(badSrc).filter((d) => d.code === ModelicaErrorCode.EVENT_CHATTERING_IDIOM.code);
    expect(diags.length).toBe(3);
    expect(diags.some((d) => d.message.includes("noEvent()"))).toBe(true);
    expect(diags.some((d) => d.message.includes("edge(x)"))).toBe(true);
    expect(diags.some((d) => d.message.includes("change(x)"))).toBe(true);

    const goodSrc = `
model SmoothEvents
  parameter Boolean useAlt = false;
  Real x(start = 0.0);
  Real y1;
  Real y2;
  Real y3;
  Boolean b(start = false);
equation
  der(x) = 1.0 - x;
  y1 = if noEvent(x > 0.5) then 1.0 else -1.0;
  y2 = noEvent(if x > 0.5 then 1.0 else -1.0);
  y3 = if useAlt then x else 0.0;
  when edge(x > 0.5) then
    b = true;
  end when;
  when change(b) then
    b = b;
  end when;
end SmoothEvents;
`;
    const cleanDiags = lintWithCst(goodSrc).filter((d) => d.code === 4168);
    expect(cleanDiags).toEqual([]);
  });

  it("M4169: detects tunable parameter dependency hazards and external C ABI mismatches via BindCVerifier", () => {
    const badSrc = `
package FmiHazards
  function badCBridge
    input Integer n;
    output Real y;
  external "C" y = bad_c_fn(n)
    annotation(Include = "int bad_c_fn(double *n, int extra);", Library = "mylib");
  end badCBridge;

  function unannotatedC
    input Real x;
    output Real y;
  external "C" y = custom_opaque(x);
  end unannotatedC;

  model TunableHazard
    parameter Real k = 2.0 annotation(Evaluate = true);
    parameter Real p = 3.0 * k annotation(Evaluate = false);
    Real x;
  equation
    x = p;
  end TunableHazard;
end FmiHazards;
`;
    const diags = lintWithCst(badSrc).filter((d) => d.code === ModelicaErrorCode.FMI_EXPORT_READINESS.code);
    expect(diags.some((d) => d.message.includes("'bad_c_fn'") && d.message.includes("BIND(C)"))).toBe(true);
    expect(diags.some((d) => d.message.includes("'custom_opaque'") && d.message.includes("Include/Library"))).toBe(
      true,
    );
    expect(diags.some((d) => d.message.includes("'p'") && d.message.includes("non-tunable"))).toBe(true);

    const goodSrc = `
package FmiClean
  function goodCBridge
    input Real x;
    input Integer n;
    output Real y;
  external "C" y = good_c_fn(x, n)
    annotation(Include = "double good_c_fn(double x, int n);", Library = "mylib");
  end goodCBridge;

  model CleanParams
    parameter Real R = 100.0;
    parameter Real C = 1e-3;
    parameter Real tau = R * C;
    Real v(start = 1.0);
  equation
    tau * der(v) = -v;
  end CleanParams;
end FmiClean;
`;
    const cleanDiags = lintWithCst(goodSrc).filter((d) => d.code === 4169);
    expect(cleanDiags).toEqual([]);
  });

  it("produces 0 false positives on clean physical models and suppresses diagnostics on syntax-error CSTs", () => {
    const cleanPhysicalModel = `
model HealthyThermalRC "Clean thermal RC model"
  parameter Boolean useAmbient = true "Use ambient source";
  parameter Real R(min = 0.1, unit = "K/W") = 10.0 "Thermal resistance";
  parameter Real C(min = 1.0, unit = "J/K") = 100.0 "Thermal capacitance";
  Real T_arr[2](each start = 300.0) "Temperatures";
  Real T(start = 300.0, fixed = true, stateSelect = StateSelect.always) "Node temperature";
  Real Q_flow "Heat flow";
equation
  T_arr = {T, 300.0};
  Q_flow = if useAmbient then (T - 300.0) / R else 0.0;
  C * der(T) = -Q_flow;
  annotation(
    Icon(coordinateSystem(extent = {{-100, -100}, {100, 100}})),
    Documentation(info = "<html><p>Healthy model</p></html>")
  );
end HealthyThermalRC;
`;
    const cleanDiags = lintWithCst(cleanPhysicalModel);
    expect(cleanDiags, `Expected 0 diagnostics on clean model, got: ${JSON.stringify(cleanDiags)}`).toEqual([]);

    const brokenSyntaxModel = `
model BrokenSyntax
  Real x(each start = 1.0;
  parameter Real p(fixed = false;
equation
  x =
end BrokenSyntax;
`;
    const brokenDiags = lintWithCst(brokenSyntaxModel);
    expect(brokenDiags).toEqual([]);
  });

  it("works cleanly without cstRoot (pure source fallback) and handles nested noEvent()", () => {
    const src = `
model SourceOnlyChecks
  Real a[2](start = 1.0);
  Real x(start = 0.0);
  Real y;
equation
  a = {x, 0.0};
  der(x) = -x;
  y = noEvent(2.0 * (if x > 0.0 then 1.0 else -1.0));
end SourceOnlyChecks;
`;
    const diags = runModelicaPedanticSotaLints(src, null);
    expect(diags.filter((d) => d.code === 4160).length).toBe(1);
    expect(diags.filter((d) => d.code === 4168)).toEqual([]);
  });
});
