// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unit tests for Wave 1 Track L1 Modelica formal verification extensions:
 * - Initialization consistency & minimal conflict core extraction (M7113, M7114)
 * - Synchronous clock-domain crossings, sample/hold freshness & SM livelock (M7506, M7507)
 * - External "C" / "FORTRAN 77" contract resolution, PlantReachabilityEnvelope, redeclare substitutability
 * - Pantelides Jacobian interval nonsingularity check via IntervalNewtonRootFinder (M7106)
 * - VerificationProofCache memoization across repeated verifyModelicaFormal calls
 */

import { VerificationProofCache } from "@modelscript/formal";
import { createWasmParser } from "@modelscript/modelica/parser";
import { DAEBuilder, EqKind, NumericalInterval, Variability, VarType } from "@modelscript/runtime";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Context } from "../src/context.js";
import {
  applyExternalContractsToArena,
  exportPlantReachabilityEnvelope,
  ExternalContractRegistry,
  parseExternalDeclaration,
  resolveExternalRoutineContract,
  verifyClocksAndStateMachinesFormal,
  verifyInitializationFormal,
  verifyModelicaFormal,
  verifyRedeclareBehavioralSubstitutability,
} from "../src/index.js";
import { NodeFileSystem } from "./node-filesystem.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const modelicaWasm = path.resolve(__dirname, "../dist/parser.wasm");
const { parser } = await createWasmParser(modelicaWasm);

function makeContext(source: string, resourceId = "formal_ext_test.mo"): Context {
  Context.registerParser(".mo", parser as unknown as Parameters<typeof Context.registerParser>[1]);
  const ctx = Context.createBatch(new NodeFileSystem());
  ctx.load(source, resourceId);
  return ctx;
}

describe("Wave 1 Track L1: Modelica formal verification extensions", () => {
  it("extracts minimal conflicting initial-equation core (M7113) and certifies consistent initialization (M7114)", async () => {
    const ctx = makeContext(`
model NonlinearInitConflict
  Real x(min = -5.0, max = 5.0);
  Real y(min = -5.0, max = 5.0);
  Real z(min = 0.0, max = 10.0);
initial equation
  x * x + y * y = 1.0;
  x = 2.0;
  y = 0.0;
  z = 3.0;
equation
  der(x) = -x;
  der(y) = -y;
  der(z) = 0.0;
end NonlinearInitConflict;

model NonlinearInitConsistent
  Real x(min = 0.5, max = 4.0);
  Real y(min = 0.5, max = 4.0);
initial equation
  x + y = 3.0;
  x * y = 2.0;
equation
  der(x) = -x;
  der(y) = -y;
end NonlinearInitConsistent;
`);

    const res = await verifyModelicaFormal(ctx, {
      classNames: ["NonlinearInitConflict", "NonlinearInitConsistent"],
      useProofCache: false,
    });

    const bad = res.diagnostics.filter((d) => d.code === 7113 && d.className === "NonlinearInitConflict");
    assert.equal(bad.length, 1, `Expected M7113 for NonlinearInitConflict: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(bad[0]!.severity, "error");
    // Unrelated equation z = 3.0 should be pruned from the minimal conflicting core
    assert.ok(!bad[0]!.message.includes("z = 3"), `Expected minimal core without z=3: ${bad[0]!.message}`);

    const goodOk = res.diagnostics.filter((d) => d.code === 7114 && d.className === "NonlinearInitConsistent");
    const goodErr = res.diagnostics.filter((d) => d.code === 7113 && d.className === "NonlinearInitConsistent");
    assert.equal(goodErr.length, 0, `Did not expect M7113 for NonlinearInitConsistent: ${JSON.stringify(goodErr)}`);
    assert.equal(
      goodOk.length,
      1,
      `Expected M7114 certification for NonlinearInitConsistent: ${JSON.stringify(res.diagnostics)}`,
    );
    assert.equal(goodOk[0]!.severity, "info");

    // Also verify direct arena API returns witness point and minimal core
    const db = ctx.queryEngine.toQueryDB();
    const entries = Array.from(ctx.queryEngine.index.symbols.values());
    const conflictSym = entries.find((e) => e.name === "NonlinearInitConflict")!;
    const okSym = entries.find((e) => e.name === "NonlinearInitConsistent")!;
    const conflictArena = ctx.flattenArena("NonlinearInitConflict", conflictSym.id, conflictSym.resourceId, {
      omcCompatibility: false,
    })!;
    const okArena = ctx.flattenArena("NonlinearInitConsistent", okSym.id, okSym.resourceId, {
      omcCompatibility: false,
    })!;
    void db;

    const directConflict = verifyInitializationFormal(conflictArena, "NonlinearInitConflict");
    assert.equal(directConflict.status, "CONFLICT");
    assert.ok(directConflict.conflictingCore.length >= 2 && directConflict.conflictingCore.length <= 3);

    const directOk = verifyInitializationFormal(okArena, "NonlinearInitConsistent");
    assert.equal(directOk.status, "CERTIFIED_CONSISTENT");
    assert.ok(directOk.witnessPoint);
  });

  it("verifies synchronous clock crossings, sample/hold freshness (M7506) and state-machine livelock (M7507)", async () => {
    const ctx = makeContext(`
model UnsafeClockFreshness
  Real u = sin(time);
  Real x_fast;
  Real y_held;
equation
  x_fast = sample(u, Clock(0.2));
  y_held = hold(x_fast);
  annotation(__ModelScript_freshness = "x_fast <= 0.05");
end UnsafeClockFreshness;

model SafeClockFreshness
  Real u = sin(time);
  Real x_fast;
  Real y_held;
equation
  x_fast = sample(u, Clock(0.02));
  y_held = hold(x_fast);
  annotation(__ModelScript_freshness = "x_fast <= 0.05");
end SafeClockFreshness;

block StA Real x = 1.0; end StA;
block StB Real x = 2.0; end StB;
block StC Real x = 3.0; end StC;

model ImmediateLivelockSM
  input Real u(min = 0.0, max = 5.0);
  StA s1;
  StB s2;
equation
  initialState(s1);
  transition(s1, s2, u >= 0.0, immediate = true, reset = true, synchronize = false, priority = 1);
  transition(s2, s1, u >= 0.0, immediate = true, reset = true, synchronize = false, priority = 1);
end ImmediateLivelockSM;

model TrapLivelockSM
  input Real u(min = 0.0, max = 5.0);
  StA s1;
  StB s2;
  StC s3;
equation
  initialState(s1);
  transition(s1, s2, u > 1.0, immediate = false, reset = true, synchronize = false, priority = 1);
  transition(s2, s3, u > 2.0, immediate = false, reset = true, synchronize = false, priority = 1);
  transition(s3, s2, u < 4.0, immediate = false, reset = true, synchronize = false, priority = 1);
end TrapLivelockSM;

model HealthyCyclicSM
  input Real u(min = 0.0, max = 5.0);
  StA s1;
  StB s2;
equation
  initialState(s1);
  transition(s1, s2, u > 1.0, immediate = false, reset = true, synchronize = false, priority = 1);
  transition(s2, s1, u < 0.5, immediate = false, reset = true, synchronize = false, priority = 1);
end HealthyCyclicSM;
`);

    const res = await verifyModelicaFormal(ctx, {
      classNames: [
        "UnsafeClockFreshness",
        "SafeClockFreshness",
        "ImmediateLivelockSM",
        "TrapLivelockSM",
        "HealthyCyclicSM",
      ],
      useProofCache: false,
    });

    const badClock = res.diagnostics.filter((d) => d.code === 7506 && d.className === "UnsafeClockFreshness");
    const okClock = res.diagnostics.filter((d) => d.code === 7506 && d.className === "SafeClockFreshness");
    assert.equal(badClock.length, 1, `Expected M7506 for UnsafeClockFreshness: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(okClock.length, 0, `Did not expect M7506 for SafeClockFreshness: ${JSON.stringify(okClock)}`);

    const badImmSm = res.diagnostics.filter((d) => d.code === 7507 && d.className === "ImmediateLivelockSM");
    const badTrapSm = res.diagnostics.filter((d) => d.code === 7507 && d.className === "TrapLivelockSM");
    const okSm = res.diagnostics.filter((d) => d.code === 7507 && d.className === "HealthyCyclicSM");
    assert.equal(badImmSm.length, 1, `Expected M7507 for ImmediateLivelockSM: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(badTrapSm.length, 1, `Expected M7507 for TrapLivelockSM: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(okSm.length, 0, `Did not expect M7507 for HealthyCyclicSM: ${JSON.stringify(okSm)}`);

    // Also test direct unbridged cross-domain check in verifyClocksAndStateMachinesFormal
    const directArena = new DAEBuilder("CrossDomainModel");
    const c1 = directArena.addVariable("c1", VarType.Clock, Variability.Discrete, 0);
    const c2 = directArena.addVariable("c2", VarType.Clock, Variability.Discrete, 0);
    const x1 = directArena.addVariable("x1", VarType.Real, Variability.Discrete, 0);
    const x2 = directArena.addVariable("x2", VarType.Real, Variability.Discrete, 0);
    const y = directArena.addVariable("y", VarType.Real, Variability.Discrete, 0);
    const u = directArena.addVariable("u", VarType.Real, Variability.Continuous, 0);
    void c1;
    void c2;
    directArena.setVarExpression(c1, directArena.addCallExpr("Clock", [directArena.addRealLiteral(0.1)]));
    directArena.setVarExpression(c2, directArena.addCallExpr("Clock", [directArena.addRealLiteral(0.25)]));
    directArena.addEquation(
      EqKind.Simple,
      directArena.addNameExpr("x1"),
      directArena.addCallExpr("sample", [directArena.addNameExpr("u"), directArena.addNameExpr("c1")]),
    );
    directArena.addEquation(
      EqKind.Simple,
      directArena.addNameExpr("x2"),
      directArena.addCallExpr("sample", [directArena.addNameExpr("u"), directArena.addNameExpr("c2")]),
    );
    directArena.addEquation(
      EqKind.Simple,
      directArena.addNameExpr("y"),
      directArena.addBinaryExpr(0 /* Add */, directArena.addNameExpr("x1"), directArena.addNameExpr("x2")),
    );
    void x1;
    void x2;
    void y;
    void u;
    const directClk = verifyClocksAndStateMachinesFormal(directArena, "CrossDomainModel");
    assert.ok(
      directClk.diagnostics.some((d) => d.code === 7506),
      "Expected M7506 on unbridged cross-domain sum",
    );
  });

  it("resolves external C / FORTRAN 77 contracts, exports PlantReachabilityEnvelope, and checks redeclare substitutability", async () => {
    const parsedC = parseExternalDeclaration('external "C" y = clamp_c(x);', "clampC");
    assert.deepEqual(parsedC, {
      language: "c",
      rawLanguage: "C",
      routineName: "clamp_c",
      lhsOutput: "y",
      argNames: ["x"],
    });

    const parsedF77 = parseExternalDeclaration('external "FORTRAN 77" ddot_kernel(n, x, y);', "ddot");
    assert.deepEqual(parsedF77, {
      language: "fortran",
      rawLanguage: "FORTRAN 77",
      routineName: "ddot_kernel",
      lhsOutput: undefined,
      argNames: ["n", "x", "y"],
    });

    // Build an external C function DAE and caller model arena
    const fnArena = new DAEBuilder("extSat");
    fnArena.externalDecl = 'external "C" y = c_saturate(x);';
    const fnIn = fnArena.addVariable("x", VarType.Real, Variability.Continuous, 1 /* Input */);
    fnArena.setVarAttr(fnIn, "min", fnArena.addRealLiteral(-10));
    fnArena.setVarAttr(fnIn, "max", fnArena.addRealLiteral(10));
    const fnOut = fnArena.addVariable("y", VarType.Real, Variability.Continuous, 2 /* Output */);
    fnArena.setVarAttr(fnOut, "min", fnArena.addRealLiteral(-1));
    fnArena.setVarAttr(fnOut, "max", fnArena.addRealLiteral(1));

    const contract = resolveExternalRoutineContract(fnArena, "extSat")!;
    assert.ok(contract);
    assert.equal(contract.sourceLanguage, "c");
    assert.equal(contract.routineName, "c_saturate");
    assert.equal(contract.isCertifiedSafe, true);
    assert.deepEqual(contract.outputs[0]?.low, -1);
    assert.deepEqual(contract.outputs[0]?.high, 1);

    const callerArena = new DAEBuilder("Caller");
    callerArena.addFunction("extSat", fnArena);
    const uVar = callerArena.addVariable("u", VarType.Real, Variability.Parameter, 0);
    callerArena.setVarExpression(uVar, callerArena.addRealLiteral(2.5));
    const outVar = callerArena.addVariable("res", VarType.Real, Variability.Continuous, 0);
    void outVar;
    callerArena.addEquation(
      EqKind.Simple,
      callerArena.addNameExpr("res"),
      callerArena.addCallExpr("extSat", [callerArena.addNameExpr("u")]),
    );

    const registry = new ExternalContractRegistry();
    const extApp = applyExternalContractsToArena(callerArena, "Caller", null, null, registry);
    assert.equal(extApp.resolvedContracts.length, 1);
    assert.equal(extApp.diagnostics.length, 0);
    const propagated = extApp.propagatedCallOutputs.get("res");
    assert.ok(propagated, "Expected propagated output interval instead of TOP");
    assert.ok(propagated.equals(new NumericalInterval(-1, 1)));

    // Caller violating external input contract [-10, 10] with u = 25.0
    const badCaller = new DAEBuilder("BadCaller");
    badCaller.addFunction("extSat", fnArena);
    const uBad = badCaller.addVariable("u", VarType.Real, Variability.Parameter, 0);
    badCaller.setVarExpression(uBad, badCaller.addRealLiteral(25.0));
    badCaller.addVariable("res", VarType.Real, Variability.Continuous, 0);
    badCaller.addEquation(
      EqKind.Simple,
      badCaller.addNameExpr("res"),
      badCaller.addCallExpr("extSat", [badCaller.addNameExpr("u")]),
    );
    const badExt = applyExternalContractsToArena(badCaller, "BadCaller");
    assert.ok(
      badExt.diagnostics.some((d) => d.code === 7504),
      `Expected precondition violation M7504: ${JSON.stringify(badExt.diagnostics)}`,
    );

    // Export PlantReachabilityEnvelope from a stable plant
    const plantCtx = makeContext(`
model SafePlant
  Real x(min = -2.0, max = 2.0, start = 1.0);
initial equation
  x = 1.0;
equation
  der(x) = -x;
end SafePlant;
`);
    const plantSym = Array.from(plantCtx.queryEngine.index.symbols.values()).find((e) => e.name === "SafePlant")!;
    const plantArena = plantCtx.flattenArena("SafePlant", plantSym.id, plantSym.resourceId, {
      omcCompatibility: false,
    })!;
    const envelope = await exportPlantReachabilityEnvelope(plantArena, "SafePlant", { timeHorizon: 0.5 });
    assert.equal(envelope.sourceLanguage, "modelica");
    assert.equal(envelope.systemName, "SafePlant");
    assert.equal(envelope.isCertifiedSafe, true);
    assert.ok(envelope.stateBounds["x"]);
    assert.ok(envelope.proofDigest && envelope.proofDigest.length === 64);

    // Redeclare behavioral substitutability via RelationalVerifier
    const baseSpec = {
      name: "LinearFilter",
      inputVar: "u",
      outputVar: "y",
      inputRange: { min: 0, max: 2 },
      maxDeviation: 0.25,
      maxLipschitzConstant: 2.0,
      constraints: [
        {
          expr: {
            kind: "sub" as const,
            left: { kind: "var" as const, name: "y" },
            right: { kind: "var" as const, name: "u" },
          },
          rel: "==" as const,
          rhs: 0,
        },
      ],
    };
    const badRedecl = {
      name: "AggressiveFilter",
      inputVar: "u",
      outputVar: "y",
      inputRange: { min: 0, max: 2 },
      constraints: [
        {
          expr: {
            kind: "sub" as const,
            left: { kind: "var" as const, name: "y" },
            right: {
              kind: "mul" as const,
              left: { kind: "const" as const, value: 4 },
              right: { kind: "var" as const, name: "u" },
            },
          },
          rel: "==" as const,
          rhs: 0,
        },
      ],
    };
    const okRedecl = {
      name: "RefinedFilter",
      inputVar: "u",
      outputVar: "y",
      inputRange: { min: 0, max: 2 },
      constraints: [
        {
          expr: {
            kind: "sub" as const,
            left: { kind: "var" as const, name: "y" },
            right: {
              kind: "add" as const,
              left: { kind: "var" as const, name: "u" },
              right: { kind: "const" as const, value: 0.05 },
            },
          },
          rel: "==" as const,
          rhs: 0,
        },
      ],
    };
    const badRedeclRes = verifyRedeclareBehavioralSubstitutability(baseSpec, badRedecl, "Plant");
    assert.equal(badRedeclRes.substitutable, false);
    assert.ok(badRedeclRes.diagnostics.some((d) => d.code === 7505));

    const okRedeclRes = verifyRedeclareBehavioralSubstitutability(baseSpec, okRedecl, "Plant");
    assert.equal(okRedeclRes.substitutable, true);
    assert.equal(okRedeclRes.diagnostics.length, 0);
  });

  it("detects singular Pantelides index-reduction Jacobians via IntervalNewtonRootFinder (M7106)", async () => {
    const ctx = makeContext(`
model SingularHighIndexDae
  Real x(min = -1.0, max = 1.0, start = 0.0);
  Real y(min = -1.0, max = 1.0, start = 0.0);
  Real z(start = 0.0);
equation
  der(x) = z;
  der(y) = -z;
  x * x + y * y = 1.0;
end SingularHighIndexDae;

model NonsingularHighIndexDae
  Real x(min = 1.0, max = 3.0, start = 2.0);
  Real y(min = 1.0, max = 3.0, start = 2.0);
  Real z(start = 0.0);
equation
  der(x) = z;
  der(y) = -z;
  x * x + y * y = 8.0;
end NonsingularHighIndexDae;
`);

    const res = await verifyModelicaFormal(ctx, {
      classNames: ["SingularHighIndexDae", "NonsingularHighIndexDae"],
      useProofCache: false,
    });

    const bad = res.diagnostics.filter((d) => d.code === 7106 && d.className === "SingularHighIndexDae");
    const good = res.diagnostics.filter((d) => d.code === 7106 && d.className === "NonsingularHighIndexDae");
    assert.ok(bad.length >= 1, `Expected M7106 for SingularHighIndexDae: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(good.length, 0, `Did not expect M7106 for NonsingularHighIndexDae: ${JSON.stringify(good)}`);
  });

  it("memoizes per-class formal verification results in VerificationProofCache and invalidates on edits", async () => {
    const cache = new VerificationProofCache();
    const ctx1 = makeContext(`
model CachedModel
  Real x(min = 0.0, max = 10.0, start = 1.0);
initial equation
  x = 1.0;
equation
  der(x) = -x;
end CachedModel;
`);

    const res1 = await verifyModelicaFormal(ctx1, { classNames: ["CachedModel"], proofCache: cache });
    assert.equal(cache.stats().misses, 1);
    assert.equal(cache.stats().hits, 0);

    const res2 = await verifyModelicaFormal(ctx1, { classNames: ["CachedModel"], proofCache: cache });
    assert.equal(cache.stats().misses, 1);
    assert.equal(cache.stats().hits, 1);
    assert.deepEqual(
      res2.diagnostics.map((d) => ({ code: d.code, message: d.message })),
      res1.diagnostics.map((d) => ({ code: d.code, message: d.message })),
    );

    // Mutate the model -> cache miss and recompute
    const ctx2 = makeContext(`
model CachedModel
  Real x(min = 0.0, max = 10.0, start = 1.0);
initial equation
  x = 1.0;
  x = 2.0;
equation
  der(x) = -x;
end CachedModel;
`);
    const res3 = await verifyModelicaFormal(ctx2, { classNames: ["CachedModel"], proofCache: cache });
    assert.equal(cache.stats().misses, 2);
    assert.ok(res3.diagnostics.some((d) => d.code === 7113));
  });
});
