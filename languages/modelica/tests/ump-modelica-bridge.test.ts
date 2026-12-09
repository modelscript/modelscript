// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  evaluateUmpFromMachiningProgram,
  HeightfieldMillingEngine,
  parseMachiningSource,
  type AstmE3012UmpResult,
} from "@modelscript/cad";
import { createWasmParser } from "@modelscript/modelica/parser";
import { initBltWasm } from "@modelscript/runtime";
import { simulateArena } from "@modelscript/simulate";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Context } from "../src/context.js";
import { applyModelicaTrajectoryToMachining, projectUmpToModelica } from "../src/projections/ump-modelica-bridge.js";
import { NodeFileSystem } from "./node-filesystem.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const modelicaWasm = path.resolve(__dirname, "../dist/parser.wasm");

const SAMPLE_GCODE = `
  (STOCK 120 80 25)
  (OP: T1 Rough Pocket)
  T01 M06
  (TOOL D=12)
  S7000 M03
  G21 G90 G17
  G0 X-30 Y-15 Z12
  G1 Z-6 F300
  G1 X30 Y-15 F700
  G1 X30 Y15
  G1 X-30 Y15
  G1 X-30 Y-15
  G0 Z12
  M05
  M30
`;

describe("Modelica NIST UMP (ASTM E3012) Closed-Loop CNC Bridge", async () => {
  const { parser, facade } = await createWasmParser(modelicaWasm);
  Context.registerParser(".mo", parser as unknown as Parameters<typeof Context.registerParser>[1]);
  await initBltWasm();

  it("projects AstmE3012UmpResult into a valid self-contained Modelica model that parses, flattens, and simulates", () => {
    const program = parseMachiningSource(SAMPLE_GCODE);
    const ump = evaluateUmpFromMachiningProgram(program, { material: "6061-T6" });

    const proj = projectUmpToModelica(ump, {
      modelName: "PocketMill_6061",
      servoBandwidthHz: 30,
      spindleEfficiency: 0.88,
      includeThermal: true,
    });

    assert.equal(proj.modelName, "PocketMill_6061");
    assert.ok(proj.summary.cycleTimeSec > 0);
    assert.ok(proj.summary.totalEnergyKwh > 0);
    assert.ok(proj.summary.peakPowerKw >= 1.4);

    assert.ok(proj.modelicaCode.includes("model PocketMill_6061"));
    assert.ok(proj.modelicaCode.includes("tau_servo * der(x_act) + x_act = x_ref - F_x / k_axis;"));
    assert.ok(proj.modelicaCode.includes("P_elec = P_idle + P_spindle_tare + P_cut / eta_spindle;"));
    assert.ok(proj.modelicaCode.includes("der(E_kWh) = P_elec / 3600.0;"));
    assert.ok(
      proj.modelicaCode.includes("C_th * der(T_spindle) = (1.0 - eta_spindle) * P_cut - G_th * (T_spindle - T_amb);"),
    );

    // 1. Parse cleanly via WASM GLR parser facade (zero syntax/parse errors)
    const root = facade.parseIncremental(proj.modelicaCode, 0, 0, proj.modelicaCode.length, "file:///PocketMill.mo");
    assert.ok(root > 0, "Expected valid CST root from WASM parser");
    const diags = facade.getDiagnostics(root, 0, 0, proj.modelicaCode);
    const parseErrors = diags.filter((d) => d.code >= 1000 && d.code < 2000);
    assert.equal(parseErrors.length, 0, `Unexpected parse errors: ${JSON.stringify(parseErrors)}`);

    // 2. Load and flatten via Context
    const ctx = Context.createBatch(new NodeFileSystem());
    const uri = "file:///PocketMill_6061.mo";
    ctx.load(proj.modelicaCode, uri);
    const arena = ctx.flattenArena("PocketMill_6061", undefined, uri);
    assert.ok(arena !== null, "Expected flattenArena to succeed");
    assert.ok(arena.varCount >= 10, `Expected >= 10 variables, got ${arena.varCount}`);
    assert.ok(arena.eqCount >= 10, `Expected >= 10 equations, got ${arena.eqCount}`);

    // 3. Simulate closed-loop mechatronics ODEs
    const sim = simulateArena(arena, {
      startTime: 0,
      stopTime: proj.summary.cycleTimeSec,
      numberOfIntervals: 80,
      solver: "dopri5",
    });
    assert.ok(sim.t.length > 10, "Expected simulation time points");

    const idxX = sim.states.indexOf("x_act");
    const idxY = sim.states.indexOf("y_act");
    const idxZ = sim.states.indexOf("z_act");
    const idxE = sim.states.indexOf("E_kWh");
    const idxT = sim.states.indexOf("T_spindle");
    assert.ok(idxX >= 0 && idxY >= 0 && idxZ >= 0 && idxE >= 0 && idxT >= 0, "Expected all mechatronic states");

    const lastRow = sim.y[sim.y.length - 1]!;
    assert.ok(lastRow[idxE]! > 0, "Simulated electrical energy E_kWh must accumulate positively");
    assert.ok(lastRow[idxT]! >= 22.0, "Spindle temperature must rise >= ambient 22 degC");

    // 4. Feed simulated Modelica trajectory back into MachiningProgram
    const traj = sim.t.map((time, k) => ({
      time,
      x_mm: sim.y[k]![idxX]!,
      y_mm: sim.y[k]![idxY]!,
      z_mm: sim.y[k]![idxZ]!,
    }));
    const tracked = applyModelicaTrajectoryToMachining(program, traj);
    assert.deepEqual(tracked.stock, program.stock);
    assert.deepEqual(tracked.tools, program.tools);
    assert.ok(tracked.segments.length >= program.segments.length);
  });

  it("downsamples dense telemetry (> 120 samples) to <= 80 breakpoints and honors includeThermal=false", () => {
    const program = parseMachiningSource(SAMPLE_GCODE);
    const baseUmp = evaluateUmpFromMachiningProgram(program, { material: "7075-T6" });

    const denseTelemetry = Array.from({ length: 180 }, (_, idx) => {
      const t = idx * 0.1;
      return {
        time: t,
        stepIndex: idx,
        x_mm: -30 + idx * 0.3,
        y_mm: -15 + Math.sin(idx * 0.15) * 10,
        z_mm: idx < 10 ? 12 - idx * 1.5 : -3,
        feedrate_mm_min: 600,
        spindle_rpm: 8000,
        mrr_cm3_min: 5.0,
        cutting_power_kW: 0.45 + 0.1 * Math.cos(idx * 0.2),
        removed_volume_pct: (idx / 180) * 15,
      };
    });

    const denseUmp: AstmE3012UmpResult = {
      ...baseUmp,
      telemetry: denseTelemetry,
      outputs: {
        ...baseUmp.outputs,
        cycleTimeSec: 17.9,
      },
    };

    const proj = projectUmpToModelica(denseUmp, {
      modelName: "123_DenseMill",
      includeThermal: false,
    });

    assert.equal(proj.modelName, "M_123_DenseMill");
    assert.ok(!proj.modelicaCode.includes("T_spindle"), "Thermal state must be omitted when includeThermal=false");

    const bpMatch = /\((\d+) telemetry breakpoints\)/.exec(proj.modelicaCode);
    assert.ok(bpMatch, "Expected breakpoint count comment in Modelica code");
    const bpCount = Number(bpMatch[1]);
    assert.ok(bpCount <= 80 && bpCount >= 2, `Expected <= 80 breakpoints, got ${bpCount}`);

    const root = facade.parseIncremental(proj.modelicaCode, 0, 0, proj.modelicaCode.length, "file:///DenseMill.mo");
    assert.ok(root > 0);
    const parseErrors = facade
      .getDiagnostics(root, 0, 0, proj.modelicaCode)
      .filter((d) => d.code >= 1000 && d.code < 2000);
    assert.equal(parseErrors.length, 0, `Unexpected parse errors: ${JSON.stringify(parseErrors)}`);
  });

  it("applyModelicaTrajectoryToMachining preserves stock/tools, tracks simulated positions, and runs in HeightfieldMillingEngine", () => {
    const program = parseMachiningSource(SAMPLE_GCODE);
    program.stock.material = "6061-T6";

    const syntheticTrajectory = [
      { time: 0.0, x_mm: -30.0, y_mm: -15.0, z_mm: 12.0 },
      { time: 0.5, x_mm: -29.85, y_mm: -14.9, z_mm: -5.9 },
      { time: 1.0, x_mm: 29.7, y_mm: -14.8, z_mm: -5.95 },
      { time: 1.5, x_mm: 29.8, y_mm: 14.9, z_mm: -5.95 },
      { time: 2.0, x_mm: -29.9, y_mm: 14.85, z_mm: -5.92 },
      { time: 2.5, x_mm: -29.95, y_mm: -14.95, z_mm: 12.0 },
    ];

    const tracked = applyModelicaTrajectoryToMachining(program, syntheticTrajectory);

    assert.equal(tracked.name, program.name);
    assert.equal(tracked.format, program.format);
    assert.equal(tracked.units, program.units);
    assert.deepEqual(tracked.stock, program.stock);
    assert.deepEqual(tracked.tools, program.tools);
    assert.notStrictEqual(tracked.stock, program.stock);
    assert.notStrictEqual(tracked.tools, program.tools);

    // Every synthetic trajectory waypoint must be reflected in the tracked segments
    for (const wp of syntheticTrajectory) {
      const hit = tracked.segments.some(
        (s) =>
          (Math.abs(s.start[0] - wp.x_mm) < 1e-4 &&
            Math.abs(s.start[1] - wp.y_mm) < 1e-4 &&
            Math.abs(s.start[2] - wp.z_mm) < 1e-4) ||
          (Math.abs(s.end[0] - wp.x_mm) < 1e-4 &&
            Math.abs(s.end[1] - wp.y_mm) < 1e-4 &&
            Math.abs(s.end[2] - wp.z_mm) < 1e-4),
      );
      assert.ok(hit, `Expected trajectory waypoint (${wp.x_mm}, ${wp.y_mm}, ${wp.z_mm}) to appear in segments`);
    }

    // Verify HeightfieldMillingEngine simulates the tracked program cleanly
    const engine = new HeightfieldMillingEngine(tracked, { resolutionX: 32, resolutionY: 32 });
    const finalFrame = engine.stepToProgress(1.0, 2.5);
    assert.ok(
      finalFrame.removedVolumeRatio > 0,
      "Tracked program must remove stock material in HeightfieldMillingEngine",
    );
  });
});
