// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createWasmParser } from "../src-gen/bindings.js";
import { Context } from "../src/context.js";
import { ModelicaErrorCode, allModelicaLints, getModelicaErrorCodeDef } from "../src/index.js";
import { NodeFileSystem } from "./node-filesystem.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe("Modelica Linter Error Code Registry & WASM CST Scope Lints", () => {
  let parser: any;
  let facade: any;

  before(async () => {
    const wasmPath = path.resolve(__dirname, "../dist/parser.wasm");
    const res = await createWasmParser(wasmPath);
    parser = res.parser;
    facade = res.facade;
    Context.registerParser(".mo", parser as any);
  });

  function getCstDiagnostics(source: string): { code: number; severity: number; message: string }[] {
    const root = facade.parseIncremental(source, 0, 0, source.length, "file:///test.mo");
    assert.ok(root > 0, "Expected facade.parseIncremental to return a valid root");
    return facade.getDiagnostics(root, 0, 0, source);
  }

  describe("1. ModelicaErrorCode Registry Integrity", () => {
    it("assigns a unique numeric code to every entry in ModelicaErrorCode (0 collisions)", () => {
      const seen = new Map<number, string>();
      const collisions: string[] = [];

      for (const [key, def] of Object.entries(ModelicaErrorCode)) {
        const existing = seen.get(def.code);
        if (existing) {
          collisions.push(`${key} and ${existing} share code ${def.code}`);
        } else {
          seen.set(def.code, key);
        }
      }

      assert.deepEqual(collisions, []);
    });

    it("resolves every ModelicaErrorCode entry 1-to-1 via getModelicaErrorCodeDef(code)", () => {
      for (const [key, def] of Object.entries(ModelicaErrorCode)) {
        const resolved = getModelicaErrorCodeDef(def.code);
        assert.ok(resolved, `Expected code ${def.code} (${key}) to resolve`);
        assert.equal(resolved.code, def.code);
        assert.equal(resolved.rule, def.rule);
      }
    });

    it("registers every CST CompilerLint numeric code in ModelicaErrorCode", () => {
      for (const [lintKey, lintRule] of Object.entries(allModelicaLints)) {
        if (lintRule.code !== undefined) {
          const resolved = getModelicaErrorCodeDef(lintRule.code);
          assert.ok(resolved, `CST lint '${lintKey}' uses unregistered numeric code ${lintRule.code}`);
          assert.equal(
            lintRule.severity,
            resolved.severity,
            `CST lint '${lintKey}' (code ${lintRule.code}) severity '${lintRule.severity}' differs from ModelicaErrorCode '${resolved.severity}'`,
          );
        }
      }
    });
  });

  describe("2. Salsa Query Modifier Diagnostics (M2006 / M2007)", () => {
    it("attaches numeric code 2006 / 2007 to checkModifierNotFound diagnostics", async () => {
      const ctx = new Context(new NodeFileSystem());
      const code = `
model Base
  Real x;
end Base;

model Test1 = Base(nonExistent = 1.0);
model Test2 = Base(redeclare Real nonExistent);
`;
      const uri = "file:///test/ModifierNotFound.mo";
      ctx.load(code, uri);
      const diags = await ctx.queryEngine.runAllLintsAsync(uri);
      const classDiag = diags.find((d: any) => d.message.includes("class or component nonExistent not found"));
      assert.ok(classDiag, `Expected M2007 diagnostic in ${JSON.stringify(diags)}`);
      assert.equal(classDiag.code, ModelicaErrorCode.MODIFIER_CLASS_NOT_FOUND.code);

      const elemDiag = diags.find((d: any) => d.message.includes("Modified element nonExistent not found"));
      assert.ok(elemDiag, `Expected M2006 diagnostic in ${JSON.stringify(diags)}`);
      assert.equal(elemDiag.code, ModelicaErrorCode.MODIFIED_ELEMENT_NOT_FOUND.code);
    });
  });

  describe("3. WASM CST Structural & Scope Lints", () => {
    it("detects extends cycles in the same scope (M4001)", () => {
      const diags = getCstDiagnostics(`
package P
  model A
    extends B;
  end A;
  model B
    extends A;
  end B;
end P;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.EXTENDS_CYCLE.code),
        `Expected M4001 in ${JSON.stringify(diags)}`,
      );
    });

    it("isolates M2005 identifier-mismatch error to the end identifier (not the entire class)", () => {
      const code = `class A1\n  Integer x;\nequation\n  x = 1;\nend A2;`;
      const diags = getCstDiagnostics(code);
      const mismatch = diags.find((d) => d.code === ModelicaErrorCode.IDENTIFIER_MISMATCH.code);
      assert.ok(mismatch, `Expected M2005 in ${JSON.stringify(diags)}`);
      assert.equal((mismatch as any).startOffset, code.lastIndexOf("A2"));
      assert.equal((mismatch as any).endOffset, code.lastIndexOf("A2") + 2);
    });

    it("detects extending a replaceable base class (M4034)", () => {
      const diags = getCstDiagnostics(`
model M
  replaceable model Base
    Real x;
  end Base;
  model Sub
    extends Base;
  end Sub;
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.REPLACEABLE_BASE_CLASS.code),
        `Expected M4034 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects non-replaceable component of a partial class in a non-partial model (M4028)", () => {
      const diags = getCstDiagnostics(`
package P
  partial model PartialBase
    Real x;
  end PartialBase;
  model Concrete
    PartialBase b;
  end Concrete;
end P;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.PARTIAL_TYPE_COMPONENT.code),
        `Expected M4028 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects cardinality() called with a class name instead of a component (M4048)", () => {
      const diags = getCstDiagnostics(`
model M
  connector C
    Real v;
    flow Real i;
  end C;
  Boolean b = cardinality(C) == 0;
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.CARDINALITY_EXPECTED_COMPONENT.code),
        `Expected M4048 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects enumeration step ranges start:step:stop (M4022)", () => {
      const diags = getCstDiagnostics(`
model M
  type Color = enumeration(red, green, blue);
  Color c[2] = {Color.red : Color.green : Color.blue};
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.ENUM_RANGE_WITH_STEP.code),
        `Expected M4022 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects scalar modifier without 'each' on an array component (M4044)", () => {
      const diags = getCstDiagnostics(`
model M
  Real x[3](start = 1.0);
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.NON_ARRAY_MODIFICATION.code),
        `Expected M4044 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects discrete variable assigned continuous time expression outside when (M4039)", () => {
      const diags = getCstDiagnostics(`
model M
  discrete Real d;
equation
  d = time;
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.DISCRETE_NOT_ON_LHS.code),
        `Expected M4039 in ${JSON.stringify(diags)}`,
      );
    });

    it("warns on missing inner declaration for an outer component in a self-contained model (M2094)", () => {
      const diags = getCstDiagnostics(`
model M
  outer Real envTemp;
  Real y;
equation
  y = envTemp;
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.MISSING_INNER.code),
        `Expected M2094 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects mixed clock domain operators in binary expression (M6001)", () => {
      const diags = getCstDiagnostics(`
model M
  Real x(start = 0.0);
  Real y;
equation
  der(x) = 1.0;
  y = sample(x, Clock(0.1)) + previous(x);
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.MIXED_CLOCK_DOMAINS.code),
        `Expected M6001 in ${JSON.stringify(diags)}`,
      );
    });

    it("allows inferred factor 0 in subSample and rejects negative factor (M6002)", () => {
      const okDiags = getCstDiagnostics(`
model M_OK
  Real u;
  Real y;
equation
  y = subSample(u, 0);
end M_OK;
`);
      assert.ok(
        !okDiags.some((d) => d.code === ModelicaErrorCode.SAMPLE_FACTOR_NOT_POSITIVE.code),
        `Expected no M6002 for inferred factor 0 in ${JSON.stringify(okDiags)}`,
      );

      const errDiags = getCstDiagnostics(`
model M_ERR
  Real u;
  Real y;
equation
  y = subSample(u, -2);
end M_ERR;
`);
      assert.ok(
        errDiags.some((d) => d.code === ModelicaErrorCode.SAMPLE_FACTOR_NOT_POSITIVE.code),
        `Expected M6002 for negative factor -2 in ${JSON.stringify(errDiags)}`,
      );
    });

    it("detects previous() applied to a non-clocked parameter/constant (M6003)", () => {
      const diags = getCstDiagnostics(`
model M
  parameter Real p = 2.0;
  Real y;
equation
  y = previous(p);
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.PREVIOUS_OUTSIDE_CLOCKED.code),
        `Expected M6003 in ${JSON.stringify(diags)}`,
      );
    });

    it("propagates clock domains across equations/variables and detects continuous previous() & non-integer factor (M6001-M6003)", () => {
      const mixedPropDiags = getCstDiagnostics(`
model MixedProp
  Clock c1 = Clock(0.1);
  Clock c2 = Clock(0.2);
  Real x;
  Real y1 = sample(x, c1);
  Real y2;
  Real z;
equation
  y2 = sample(x, c2);
  z = y1 + y2;
end MixedProp;
`);
      assert.ok(
        mixedPropDiags.some((d) => d.code === ModelicaErrorCode.MIXED_CLOCK_DOMAINS.code),
        `Expected M6001 for propagated mixed clocks in ${JSON.stringify(mixedPropDiags)}`,
      );

      const validSameClockDiags = getCstDiagnostics(`
model SameClockOk
  Clock c1 = Clock(0.1);
  Real x;
  Real y1;
  Real z;
equation
  y1 = sample(x, c1);
  z = y1 + previous(y1);
end SameClockOk;
`);
      assert.ok(
        !validSameClockDiags.some(
          (d) =>
            d.code === ModelicaErrorCode.MIXED_CLOCK_DOMAINS.code ||
            d.code === ModelicaErrorCode.PREVIOUS_OUTSIDE_CLOCKED.code,
        ),
        `Did not expect M6001/M6003 for same-clock previous(y1), got ${JSON.stringify(validSameClockDiags)}`,
      );

      const contPrevDiags = getCstDiagnostics(`
model ContPrev
  Real x(start = 0.0);
  Real y;
equation
  der(x) = 1.0;
  y = previous(x);
end ContPrev;
`);
      assert.ok(
        contPrevDiags.some((d) => d.code === ModelicaErrorCode.PREVIOUS_OUTSIDE_CLOCKED.code),
        `Expected M6003 for previous(continuous x) in ${JSON.stringify(contPrevDiags)}`,
      );

      const nonIntFactorDiags = getCstDiagnostics(`
model NonIntFactor
  Real u;
  Real y;
equation
  y = subSample(u, 1.5);
end NonIntFactor;
`);
      assert.ok(
        nonIntFactorDiags.some((d) => d.code === ModelicaErrorCode.SAMPLE_FACTOR_NOT_POSITIVE.code),
        `Expected M6002 for non-integer factor 1.5 in ${JSON.stringify(nonIntFactorDiags)}`,
      );
    });

    it("unifies hierarchical dotted clock domains across components and connect() equations (M6001, M6003)", () => {
      const connectMismatchDiags = getCstDiagnostics(`
package HierClocks1
  model SourceA
    Clock c = Clock(0.1);
    Real x;
    output Real y = sample(x, c);
  end SourceA;

  model SourceB
    Clock c = Clock(0.2);
    Real x;
    input Real u;
  equation
    u = sample(x, c);
  end SourceB;

  model TopConnectMismatch
    SourceA a;
    SourceB b;
  equation
    connect(a.y, b.u);
  end TopConnectMismatch;
end HierClocks1;
`);
      assert.ok(
        connectMismatchDiags.some((d) => d.code === ModelicaErrorCode.MIXED_CLOCK_DOMAINS.code),
        `Expected M6001 for connect(a.y, b.u) across different clocks in ${JSON.stringify(connectMismatchDiags)}`,
      );

      const eqMismatchDiags = getCstDiagnostics(`
package HierClocks2
  model PortBlock
    input Real u;
    output Real y;
  equation
    y = u;
  end PortBlock;

  model TopEqMismatch
    Clock c1 = Clock(0.1);
    Clock c2 = Clock(0.2);
    Real x;
    PortBlock a;
    PortBlock b;
  equation
    a.u = sample(x, c1);
    b.u = sample(x, c2);
    a.y = b.y;
  end TopEqMismatch;
end HierClocks2;
`);
      assert.ok(
        eqMismatchDiags.some((d) => d.code === ModelicaErrorCode.MIXED_CLOCK_DOMAINS.code),
        `Expected M6001 for equated hierarchical dotted ports a.y = b.y in ${JSON.stringify(eqMismatchDiags)}`,
      );

      const compositeConnectDiags = getCstDiagnostics(`
package HierClocks3
  connector SigConn
    Real v;
  end SigConn;

  model CompA
    SigConn p;
    Real x;
  equation
    p.v = sample(x, Clock(0.1));
  end CompA;

  model CompB
    SigConn p;
    Real x;
  equation
    p.v = sample(x, Clock(0.2));
  end CompB;

  model TopComposite
    CompA a;
    CompB b;
  equation
    connect(a.p, b.p);
  end TopComposite;
end HierClocks3;
`);
      assert.ok(
        compositeConnectDiags.some((d) => d.code === ModelicaErrorCode.MIXED_CLOCK_DOMAINS.code),
        `Expected M6001 for composite connect(a.p, b.p) across different clocks in ${JSON.stringify(compositeConnectDiags)}`,
      );

      const sameClockHierOkDiags = getCstDiagnostics(`
package HierClocksOk
  model Source
    Clock c = Clock(0.1);
    Real x;
    output Real y = sample(x, c);
  end Source;

  model PassThrough
    input Real u;
    output Real y;
  equation
    y = u;
  end PassThrough;

  model TopOk
    Source a;
    PassThrough b;
    Real z;
  equation
    connect(a.y, b.u);
    z = b.y + previous(b.y);
  end TopOk;
end HierClocksOk;
`);
      assert.ok(
        !sameClockHierOkDiags.some(
          (d) =>
            d.code === ModelicaErrorCode.MIXED_CLOCK_DOMAINS.code ||
            d.code === ModelicaErrorCode.PREVIOUS_OUTSIDE_CLOCKED.code,
        ),
        `Did not expect M6001/M6003 for same-clock hierarchical connect + previous(b.y), got ${JSON.stringify(sameClockHierOkDiags)}`,
      );

      const contSubPrevDiags = getCstDiagnostics(`
package HierContPrev
  model ContinuousSource
    Real x(start = 0.0);
    output Real y;
  equation
    der(x) = 1.0;
    y = x;
  end ContinuousSource;

  model TopContPrev
    ContinuousSource a;
    Real z;
  equation
    z = previous(a.y);
  end TopContPrev;
end HierContPrev;
`);
      assert.ok(
        contSubPrevDiags.some((d) => d.code === ModelicaErrorCode.PREVIOUS_OUTSIDE_CLOCKED.code),
        `Expected M6003 for previous(a.y) on unclocked continuous subcomponent variable in ${JSON.stringify(contSubPrevDiags)}`,
      );
    });

    it("detects hold() inside continuous der() operator (M6004)", () => {
      const diags = getCstDiagnostics(`
model M
  Real x;
  Real y;
equation
  y = der(hold(x));
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.HOLD_IN_CONTINUOUS.code),
        `Expected M6004 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects duplicate initialState() calls in the same state machine scope (M6010)", () => {
      const diags = getCstDiagnostics(`
model M
  Real s1;
  Real s2;
equation
  initialState(s1);
  initialState(s2);
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.DUPLICATE_INITIAL_STATE.code),
        `Expected M6010 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects impure function called inside a pure function (M6020)", () => {
      const diags = getCstDiagnostics(`
package P
  impure function sideEffect
    input Real x;
    output Real y;
  algorithm
    y := x;
  end sideEffect;

  pure function compute
    input Real x;
    output Real y;
  algorithm
    y := sideEffect(x);
  end compute;
end P;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.IMPURE_CALLED_IN_PURE.code),
        `Expected M6020 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects impure function called inside a continuous equation outside when (M6021)", () => {
      const diags = getCstDiagnostics(`
package P
  impure function sideEffect
    input Real x;
    output Real y;
  algorithm
    y := x;
  end sideEffect;

  model M
    Real y;
  equation
    y = sideEffect(1.0);
  end M;
end P;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.IMPURE_IN_EQUATION_SECTION.code),
        `Expected M6021 in ${JSON.stringify(diags)}`,
      );
    });

    it("warns on unused protected parameter in a concrete model with equations (M4123)", () => {
      const diags = getCstDiagnostics(`
model M
  Real x;
protected
  parameter Real unusedParam = 42.0;
equation
  x = 1.0;
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.UNUSED_PROTECTED_PARAMETER.code),
        `Expected M4123 in ${JSON.stringify(diags)}`,
      );
    });

    it("allows direct outside-connector stream read and flags inside subcomponent stream read without inStream() (M4124)", () => {
      const okDiags = getCstDiagnostics(`
package P_OK
  connector FluidPort
    flow Real m_flow;
    stream Real h_outflow;
  end FluidPort;

  model Comp
    FluidPort port;
    Real h_internal;
  equation
    h_internal = port.h_outflow;
  end Comp;
end P_OK;
`);
      assert.ok(
        !okDiags.some((d) => d.code === ModelicaErrorCode.STREAM_MISSING_INSTREAM.code),
        `Expected no M4124 for outside connector port.h_outflow in ${JSON.stringify(okDiags)}`,
      );

      const errDiags = getCstDiagnostics(`
package P_ERR
  connector FluidPort
    flow Real m_flow;
    stream Real h_outflow;
  end FluidPort;

  model Pipe
    FluidPort port;
  end Pipe;

  model Comp
    Pipe pipe;
    Real h_internal;
  equation
    h_internal = pipe.port.h_outflow;
  end Comp;
end P_ERR;
`);
      assert.ok(
        errDiags.some((d) => d.code === ModelicaErrorCode.STREAM_MISSING_INSTREAM.code),
        `Expected M4124 for inside subcomponent stream access pipe.port.h_outflow in ${JSON.stringify(errDiags)}`,
      );
    });

    it("detects variable declared with both stream and flow prefixes (M4125)", () => {
      const diags = getCstDiagnostics(`
package P
  type FlowReal = flow Real;
  connector BadStreamConnector
    stream FlowReal h;
  end BadStreamConnector;
end P;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.STREAM_MIXED_WITH_FLOW.code),
        `Expected M4125 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects inner/outer component causality mismatch between input and output (M4126)", () => {
      const diags = getCstDiagnostics(`
model System
  inner output Real busSignal;
  model Sub
    outer input Real busSignal;
  end Sub;
  Sub sub;
equation
  busSignal = 1.0;
end System;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.INNER_OUTER_CAUSALITY_MISMATCH.code),
        `Expected M4126 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects continuous state variable assigned directly inside when-equation instead of reinit() (M5045)", () => {
      const diags = getCstDiagnostics(`
model Bouncing
  Real x(start = 1.0);
equation
  der(x) = -1.0;
  when x <= 0.0 then
    x = 1.0;
  end when;
end Bouncing;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.CONTINUOUS_VARIABLE_IN_WHEN.code),
        `Expected M5045 in ${JSON.stringify(diags)}`,
      );
    });

    it("warns on deprecated cardinality() operator usage (M5046)", () => {
      const diags = getCstDiagnostics(`
model M
  connector C
    Real v;
    flow Real i;
  end C;
  C c;
  Real x;
equation
  if cardinality(c) == 0 then
    x = 0.0;
  else
    x = 1.0;
  end if;
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.DEPRECATED_CARDINALITY_OPERATOR.code),
        `Expected M5046 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects invalid or non-positive transition priority in state machine (M6050)", () => {
      const diags = getCstDiagnostics(`
model StateMachinePrio
  Real s1;
  Real s2;
equation
  initialState(s1);
  transition(s1, s2, true, priority = 0);
end StateMachinePrio;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.CLOCK_TRANSITION_PRIORITY_INVALID.code),
        `Expected M6050 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects firstTick() applied to continuous time or parameter expression (M6051)", () => {
      const diags = getCstDiagnostics(`
model M
  Boolean b;
equation
  b = firstTick(time);
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.FIRST_TICK_INVALID_ARGUMENT.code),
        `Expected M6051 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects interval() applied to continuous time or parameter expression (M6052)", () => {
      const diags = getCstDiagnostics(`
model M
  parameter Real p = 0.1;
  Real dt;
equation
  dt = interval(p);
end M;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.INTERVAL_INVALID_ARGUMENT.code),
        `Expected M6052 in ${JSON.stringify(diags)}`,
      );
    });

    it("warns on class missing a description string (M4130)", () => {
      const diags = getCstDiagnostics(`
model NoDescModel
  Real x;
equation
  x = 0;
end NoDescModel;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.CLASS_MISSING_DESCRIPTION.code),
        `Expected M4130 in ${JSON.stringify(diags)}`,
      );
    });

    it("warns on public parameter missing a description string (M4131)", () => {
      const diags = getCstDiagnostics(`
model ParamNoDesc "Valid model description"
  parameter Real p = 1.0;
equation
end ParamNoDesc;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.PARAMETER_MISSING_DESCRIPTION.code),
        `Expected M4131 in ${JSON.stringify(diags)}`,
      );
    });

    it("extracts bare parameter name when modifiers are present (M4131)", () => {
      const diags = getCstDiagnostics(`
model ParamModNoDesc "Valid model description"
  parameter Real isp(unit = "s") = 314.0;
equation
end ParamModNoDesc;
`);
      const diag = diags.find((d) => d.code === ModelicaErrorCode.PARAMETER_MISSING_DESCRIPTION.code);
      assert.ok(diag, `Expected M4131 in ${JSON.stringify(diags)}`);
      assert.ok(diag.message.includes("'isp'"), `Expected message to contain 'isp', got: ${diag.message}`);
    });

    it("warns on public constant missing a description string (M4132)", () => {
      const diags = getCstDiagnostics(`
model ConstNoDesc "Valid model description"
  constant Real c = 2.718;
equation
end ConstNoDesc;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.CONSTANT_MISSING_DESCRIPTION.code),
        `Expected M4132 in ${JSON.stringify(diags)}`,
      );
    });

    it("warns on resource reference using absolute filesystem path (M4136)", () => {
      const diags = getCstDiagnostics(`
model AbsPathModel "Description"
  String p = "C:/data/table.mat";
equation
end AbsPathModel;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.RESOURCE_ABSOLUTE_PATH.code),
        `Expected M4136 in ${JSON.stringify(diags)}`,
      );
    });

    it("detects empty or broken modelica:// URI reference (M4134)", async () => {
      const diags = getCstDiagnostics(`
model BrokenUriModel "Description"
  String u = "modelica://";
equation
end BrokenUriModel;
`);
      assert.ok(
        diags.some((d) => d.code === ModelicaErrorCode.BROKEN_MODELICA_URI.code),
        `Expected M4134 in ${JSON.stringify(diags)}`,
      );

      const rootSlashDiags = getCstDiagnostics(`
model BrokenSlashUri "Description"
  String u = "modelica:///Resources/data.txt";
equation
end BrokenSlashUri;
`);
      assert.ok(
        rootSlashDiags.some((d) => d.code === ModelicaErrorCode.BROKEN_MODELICA_URI.code),
        `Expected M4134 for empty package prefix in ${JSON.stringify(rootSlashDiags)}`,
      );

      const ctx = new Context(new NodeFileSystem());
      ctx.load(
        `package KnownPkg "Known library"
end KnownPkg;`,
        "file:///KnownPkg.mo",
      );
      ctx.load(
        `model UriCheckModel "Check modelica:// package prefixes"
  String okUri = "modelica://KnownPkg/Resources/img.png";
  String badUri = "modelica://MissingPkg/Resources/img.png";
end UriCheckModel;`,
        "file:///UriCheckModel.mo",
      );
      const salsaDiags = (await ctx.queryEngine.runAllLintsAsync("file:///UriCheckModel.mo")).filter(
        (d) => d.code === ModelicaErrorCode.BROKEN_MODELICA_URI.code,
      );
      assert.equal(salsaDiags.length, 1, `Expected exactly 1 M4134 for MissingPkg, got ${JSON.stringify(salsaDiags)}`);
      assert.ok(salsaDiags[0]!.message.includes("MissingPkg"));
    });

    it("does not report M4130, M4131, or M4132 when descriptions are provided", () => {
      const diags = getCstDiagnostics(`
model Untitled "Untitled engineering model"
  parameter Real p = 1.0 "Param description";
  constant Real c = 2.0 "Constant description";
  annotation(
    Icon(coordinateSystem(preserveAspectRatio = false, extent = {{-100, -100}, {100, 100}})),
    Diagram(coordinateSystem(preserveAspectRatio = false, extent = {{-100, -100}, {100, 100}}))
  );
end Untitled;
`);
      assert.ok(
        !diags.some((d) => [4130, 4131, 4132].includes(d.code)),
        `Did not expect M4130/M4131/M4132 but got: ${JSON.stringify(diags)}`,
      );
    });
  });
});
