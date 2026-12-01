// SPDX-License-Identifier: AGPL-3.0-or-later

import { initBltWasm } from "@modelscript/runtime";
import { simulateArena } from "@modelscript/simulate";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  analyzeMobility,
  getWasmKinematicsBridge,
  lintSimpackModel,
  lowerSimpackToDae,
  parseSpckXml,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(__dirname, "..", "testsuite", "DoubleWishbone.spck");

describe("SIMPACK Double-Wishbone Automotive Suspension Benchmark", () => {
  it("should parse and validate the Double-Wishbone suspension mechanism", () => {
    const xml = fs.readFileSync(fixturePath, "utf-8");
    const model = parseSpckXml(xml, "DoubleWishbone");

    assert.equal(model.name, "DoubleWishbone");
    assert.equal(model.bodies.size, 5);
    assert.equal(model.markers.size, 12);
    assert.equal(model.joints.size, 5);
    assert.equal(model.forces.size, 1);

    const diags = lintSimpackModel(model);
    assert.equal(diags.length, 0, "Benchmark model must have zero lint diagnostics");

    const mobility = analyzeMobility(model);
    assert.equal(mobility.numBodies, 5);
    assert.equal(mobility.numJoints, 5);

    // 5 moving bodies (30 coord dofs) - (3 revolute * 5 + 2 spherical * 3 = 21 constraints) = 9 dofs
    // (6 chassis rigid dofs + 1 suspension vertical dof + 1 steering dof + 1 wheel spin dof = 9 dofs)
    assert.equal(mobility.calculatedMobility, 9);
    assert.equal(mobility.isOverconstrained, false);
  });

  it("should lower Double-Wishbone dynamics into DAE and simulate jounce response", async () => {
    await initBltWasm();

    const xml = fs.readFileSync(fixturePath, "utf-8");
    const model = parseSpckXml(xml, "DoubleWishbone");
    const dae = lowerSimpackToDae(model);

    // 5 bodies * 12 vars + 1 coilover * 3 vars = 63 variables
    assert.equal(dae.varCount, 63);
    // 63 constitutive/Newton-Euler equations + 5 joints * 3 position constraints = 78 equations
    assert.equal(dae.eqCount, 78);

    // Apply 50 mm vertical bump to wheel hub
    const hubZIdx = dae.lookupVariable("b_hub.z");
    assert.ok(hubZIdx >= 0);
    dae.setVarStartValue(hubZIdx, 0.05);

    const result = simulateArena(dae, {
      startTime: 0,
      stopTime: 0.4,
      step: 0.002,
      outputStringIds: [dae.getVarNameId(hubZIdx), dae.interner.intern("b_hub.vz")],
    });

    assert.ok(result.t.length > 100);
    const zStateIdx = result.states.indexOf("b_hub.z");
    assert.ok(zStateIdx >= 0);
    assert.ok(Number.isFinite(result.y[0]![zStateIdx]));
    assert.ok(result.states.includes("b_hub.vz"));

    // With Baumgarte stabilization, b_hub.z remains a dynamic ODE state initialized to 0.05
    const baumgarteDae = lowerSimpackToDae(model, undefined, { stabilization: "baumgarte" });
    const bgHubZIdx = baumgarteDae.lookupVariable("b_hub.z");
    assert.ok(bgHubZIdx >= 0);
    baumgarteDae.setVarStartValue(bgHubZIdx, 0.05);
    const bgResult = simulateArena(baumgarteDae, {
      startTime: 0,
      stopTime: 0.1,
      step: 0.002,
    });
    const bgZIdx = bgResult.states.indexOf("b_hub.z");
    assert.ok(bgZIdx >= 0);
    assert.equal(bgResult.y[0]![bgZIdx], 0.05);
  });

  it("should maintain finite values throughout the full simulateArena trajectory for raw and baumgarte DAE", async () => {
    await initBltWasm();

    const xml = fs.readFileSync(fixturePath, "utf-8");
    const model = parseSpckXml(xml, "DoubleWishbone");

    // Default (algebraic) mode without explicit outputStringIds
    const rawDae = lowerSimpackToDae(model);
    const rawHubZIdx = rawDae.lookupVariable("b_hub.z");
    assert.ok(rawHubZIdx >= 0);
    rawDae.setVarStartValue(rawHubZIdx, 0.05);
    const rawResult = simulateArena(rawDae, { startTime: 0, stopTime: 0.4, step: 0.002 });
    const rawZIdx = rawResult.states.indexOf("b_hub.z");
    assert.ok(rawZIdx >= 0, "b_hub.z must remain in states for default lowering");
    assert.ok(rawResult.t.length > 100);
    for (let stepIdx = 0; stepIdx < rawResult.y.length; stepIdx++) {
      const row = rawResult.y[stepIdx]!;
      for (let colIdx = 0; colIdx < row.length; colIdx++) {
        assert.ok(
          Number.isFinite(row[colIdx]),
          `raw trajectory non-finite at step=${stepIdx} state=${rawResult.states[colIdx]}`,
        );
      }
    }
    assert.ok(Number.isFinite(rawResult.y[rawResult.y.length - 1]![rawZIdx]));

    // Baumgarte stabilization mode
    const bgDae = lowerSimpackToDae(model, undefined, { stabilization: "baumgarte" });
    const bgHubZIdx = bgDae.lookupVariable("b_hub.z");
    assert.ok(bgHubZIdx >= 0);
    bgDae.setVarStartValue(bgHubZIdx, 0.05);
    const bgResult = simulateArena(bgDae, { startTime: 0, stopTime: 0.1, step: 0.002 });
    const bgZIdx = bgResult.states.indexOf("b_hub.z");
    assert.ok(bgZIdx >= 0);
    assert.equal(bgResult.y[0]![bgZIdx], 0.05);
    for (let stepIdx = 0; stepIdx < bgResult.y.length; stepIdx++) {
      const row = bgResult.y[stepIdx]!;
      for (let colIdx = 0; colIdx < row.length; colIdx++) {
        assert.ok(
          Number.isFinite(row[colIdx]),
          `baumgarte trajectory non-finite at step=${stepIdx} state=${bgResult.states[colIdx]}`,
        );
      }
    }
    assert.ok(Number.isFinite(bgResult.y[bgResult.y.length - 1]![bgZIdx]));
  });

  it("should evaluate all suspension joints in WebAssembly linear memory", async () => {
    const bridge = getWasmKinematicsBridge();
    const xml = fs.readFileSync(fixturePath, "utf-8");
    const model = parseSpckXml(xml, "DoubleWishbone");

    const identity = bridge.identityMatrix();
    const markerTransforms = Array.from(model.markers.values()).map((m) => ({
      position: m.position,
      rotation: identity,
    }));

    const markerMap = new Map(Array.from(model.markers.keys()).map((k, idx) => [k, idx]));

    const jointSpecs = Array.from(model.joints.values()).map((j) => ({
      id: j.id,
      type: j.type,
      markerAIdx: markerMap.get(j.fromMarker) ?? 0,
      markerBIdx: markerMap.get(j.toMarker) ?? 0,
    }));

    const residuals = bridge.batchEvaluateJoints(jointSpecs, markerTransforms);
    assert.equal(residuals.length, 5);
    for (const r of residuals) {
      assert.ok(r.constraintNorm >= 0);
    }
  });
});
