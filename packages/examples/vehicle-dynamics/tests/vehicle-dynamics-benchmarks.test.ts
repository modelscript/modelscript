// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";

import type { Dirent, FileSystem, Stats } from "@modelscript/dsl/utils";
import { generateFmi3 } from "@modelscript/exchange";
import { Context } from "@modelscript/modelica";
import { createWasmParser } from "@modelscript/modelica/parser";
import { lintOpenDrive, parseOpenDrive } from "@modelscript/opendrive";
import { falsifyScenario, parseOpenScenario, verifyOddReachability } from "@modelscript/openscenario";
import { initBltWasm, type DAEBuilder } from "@modelscript/runtime";
import { simulateArena, type ArenaSimulationResult } from "@modelscript/simulate";
import { lintSsd, parseSsd } from "@modelscript/ssp";

class WorkspaceNodeFs implements FileSystem {
  basename(p: string): string {
    return path.basename(p);
  }
  extname(p: string): string {
    return path.extname(p);
  }
  join(...p: string[]): string {
    return path.join(...p);
  }
  read(p: string): string {
    return fs.readFileSync(p, "utf8");
  }
  readBinary(p: string): Uint8Array {
    return fs.readFileSync(p);
  }
  readdir(p: string): Dirent[] {
    return fs.readdirSync(p, { withFileTypes: true }) as unknown as Dirent[];
  }
  resolve(...p: string[]): string {
    return path.resolve(...p);
  }
  get sep(): string {
    return path.sep;
  }
  stat(p: string): Stats | null {
    return (fs.statSync(p, { throwIfNoEntry: false }) as unknown as Stats) ?? null;
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const modelicaWasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");

let parserReady = false;

async function ensureModelicaRuntime(): Promise<void> {
  if (parserReady) return;
  const { parser } = await createWasmParser(modelicaWasmPath);
  Context.registerParser(".mo", parser as never);
  await initBltWasm();
  parserReady = true;
}

let flattenCounter = 0;

async function flattenModel(fileName: string, modelName: string): Promise<DAEBuilder> {
  await ensureModelicaRuntime();
  const fullPath = path.resolve(pkgRoot, "modelica", fileName);
  const src = fs.readFileSync(fullPath, "utf8");
  const ctx = new Context(new WorkspaceNodeFs());
  const uri = `file:///vehicle-dynamics/${++flattenCounter}/${fileName}`;
  ctx.load(src, uri);
  const arena = ctx.flattenArena(modelName, undefined, uri, { omcCompatibility: true });
  assert.ok(arena !== null, `Failed to flatten ${modelName} from ${fileName}`);
  return arena;
}

function getColumn(res: ArenaSimulationResult, name: string): number[] {
  const idx = res.states.indexOf(name);
  assert.ok(idx >= 0, `Expected variable '${name}' in simulation output [${res.states.join(", ")}]`);
  return res.y.map((row) => {
    const val = row[idx];
    assert.ok(val !== undefined && Number.isFinite(val), `Non-finite value for '${name}'`);
    return val;
  });
}

function getFinalVal(res: ArenaSimulationResult, name: string): number {
  const col = getColumn(res, name);
  const last = col[col.length - 1];
  assert.ok(last !== undefined);
  return last;
}

function internIds(arena: DAEBuilder, names: readonly string[]): number[] {
  return names.map((n) => arena.interner.intern(n));
}

function evalPacejkaMf52Analytical(
  kappa: number,
  alpha: number,
  Fz: number,
  gamma: number,
  muRoad = 1.0,
): { FxPure: number; FyPure: number; Fx: number; Fy: number } {
  const Fz0 = 4000.0;
  const FzEff = Math.max(Fz, 50.0);
  const dfz = (FzEff - Fz0) / Fz0;

  const PCX1 = 1.65;
  const PDX1 = 1.05;
  const PDX2 = -0.12;
  const PEX1 = 0.35;
  const PEX2 = -0.08;
  const PEX3 = 0.02;
  const PEX4 = 0.0;
  const PKX1 = 21.5;
  const PKX2 = -0.5;
  const PKX3 = 0.1;
  const PHX1 = 0.001;
  const PHX2 = -0.0005;
  const PVX1 = 0.01;
  const PVX2 = 0.005;

  const PCY1 = 1.35;
  const PDY1 = 0.98;
  const PDY2 = -0.14;
  const PDY3 = 0.45;
  const PEY1 = -0.45;
  const PEY2 = -0.12;
  const PEY3 = 0.05;
  const PEY4 = -1.2;
  const PKY1 = 18.0;
  const PKY2 = 1.85;
  const PKY3 = 0.35;
  const PHY1 = 0.002;
  const PHY2 = -0.001;
  const PHY3 = 0.04;
  const PVY1 = 0.015;
  const PVY2 = -0.008;
  const PVY3 = 0.12;
  const PVY4 = 0.05;

  const RBX1 = 12.5;
  const RBX2 = 10.0;
  const RCX1 = 1.05;
  const RBY1 = 11.0;
  const RBY2 = 8.5;
  const RBY3 = 0.01;
  const RCY1 = 1.02;

  const muX = Math.max(0.05, (PDX1 + PDX2 * dfz) * muRoad);
  const muY = Math.max(0.05, (PDY1 + PDY2 * dfz) * (1.0 - PDY3 * gamma * gamma) * muRoad);

  const SHx = PHX1 + PHX2 * dfz;
  const SVx = FzEff * (PVX1 + PVX2 * dfz);
  const kappaX = kappa + SHx;
  const Cx = PCX1;
  const Dx = muX * FzEff;
  const Ex = Math.min(0.99, (PEX1 + PEX2 * dfz + PEX3 * dfz * dfz) * (1.0 - PEX4 * (kappaX >= 0 ? 1 : -1)));
  const Kxk = FzEff * (PKX1 + PKX2 * dfz) * Math.exp(PKX3 * dfz);
  const Bx = Kxk / (Cx * Dx + 1e-6);
  const FxPure = Dx * Math.sin(Cx * Math.atan(Bx * kappaX - Ex * (Bx * kappaX - Math.atan(Bx * kappaX)))) + SVx;

  const SHy = PHY1 + PHY2 * dfz + PHY3 * gamma;
  const SVy = FzEff * (PVY1 + PVY2 * dfz + (PVY3 + PVY4 * dfz) * gamma);
  const alphaY = alpha + SHy;
  const Cy = PCY1;
  const Dy = muY * FzEff;
  const Ey = Math.min(0.99, (PEY1 + PEY2 * dfz) * (1.0 - (PEY3 + PEY4 * gamma) * (alphaY >= 0 ? 1 : -1)));
  const Kya = PKY1 * Fz0 * Math.sin(2.0 * Math.atan(FzEff / (PKY2 * Fz0))) * (1.0 - PKY3 * Math.abs(gamma));
  const By = Kya / (Cy * Dy + 1e-6);
  const FyPure = Dy * Math.sin(Cy * Math.atan(By * alphaY - Ey * (By * alphaY - Math.atan(By * alphaY)))) + SVy;

  const Bxa = RBX1 * Math.cos(Math.atan(RBX2 * kappa));
  const Gxa = Math.cos(RCX1 * Math.atan(Bxa * alpha));
  const Byk = RBY1 * Math.cos(Math.atan(RBY2 * (alpha - RBY3)));
  const Gyk = Math.cos(RCY1 * Math.atan(Byk * kappa));

  return {
    FxPure,
    FyPure,
    Fx: Gxa * FxPure,
    Fy: Gyk * FyPure,
  };
}

describe("Track D — Validated Open-Source Vehicle Dynamics & EV Powertrain Library", () => {
  test("1. Arena Flattening & Simulation Gate: all 5 Modelica models flatten and simulate cleanly", async () => {
    const specs: ReadonlyArray<{
      file: string;
      model: string;
      stopTime: number;
      expectedStates: number;
    }> = [
      { file: "PacejkaTire.mo", model: "PacejkaTire", stopTime: 2.0, expectedStates: 1 },
      { file: "Bicycle3DOF.mo", model: "Bicycle3DOF", stopTime: 4.0, expectedStates: 6 },
      { file: "Vehicle7DOF.mo", model: "Vehicle7DOF", stopTime: 4.0, expectedStates: 12 },
      { file: "Vehicle14DOF.mo", model: "Vehicle14DOF", stopTime: 4.0, expectedStates: 24 },
      { file: "EvPowertrainThermal.mo", model: "EvPowertrainThermal", stopTime: 15.0, expectedStates: 8 },
    ];

    for (const spec of specs) {
      const arena = await flattenModel(spec.file, spec.model);
      const res = simulateArena(arena, {
        startTime: 0,
        stopTime: spec.stopTime,
        step: 0.02,
        solver: "dopri5",
      });
      assert.ok(res.t.length > 50, `${spec.model} trajectory must be non-empty`);
      assert.equal(
        res.states.length,
        spec.expectedStates,
        `${spec.model} expected ${spec.expectedStates} continuous states, got ${res.states.length} (${res.states.join(", ")})`,
      );
      for (const row of res.y) {
        for (const v of row) {
          assert.ok(Number.isFinite(v), `${spec.model} produced non-finite state value`);
        }
      }
      console.log(
        `  [Gate] ${spec.model}: vars=${arena.varCount}, eqs=${arena.eqCount}, states=${res.states.length}, steps=${res.t.length}`,
      );
    }
  });

  test("2. Pacejka MF-5.2 Analytical Parity: pure & combined-slip forces match closed-form within 1e-5", async () => {
    const operatingPoints = [
      { kappa: 0.08, alpha: 0.06, Fz: 4500.0, gamma: 0.02 },
      { kappa: -0.1, alpha: 0.04, Fz: 3200.0, gamma: -0.01 },
      { kappa: 0.03, alpha: -0.09, Fz: 5800.0, gamma: 0.0 },
    ] as const;

    let maxRelErr = 0;

    for (const pt of operatingPoints) {
      const arena = await flattenModel("PacejkaTire.mo", "PacejkaTire");
      const outIds = internIds(arena, ["alpha_dyn", "Fx_pure", "Fy_pure", "Fx", "Fy", "mu_x", "mu_y"]);
      const res = simulateArena(arena, {
        startTime: 0,
        stopTime: 2.0,
        step: 0.02,
        solver: "dopri5",
        parameterOverrides: new Map([
          ["kappa_cmd", pt.kappa],
          ["alpha_cmd", pt.alpha],
          ["Fz_cmd", pt.Fz],
          ["gamma_cmd", pt.gamma],
        ]),
        outputStringIds: outIds,
      });

      const alphaDyn = getFinalVal(res, "alpha_dyn");
      const fxPure = getFinalVal(res, "Fx_pure");
      const fyPure = getFinalVal(res, "Fy_pure");
      const fx = getFinalVal(res, "Fx");
      const fy = getFinalVal(res, "Fy");

      assert.ok(Math.abs(alphaDyn - pt.alpha) < 1e-6, `Lateral relaxation failed to reach steady state`);

      const ref = evalPacejkaMf52Analytical(pt.kappa, pt.alpha, pt.Fz, pt.gamma);
      for (const [label, actual, expected] of [
        ["Fx_pure", fxPure, ref.FxPure],
        ["Fy_pure", fyPure, ref.FyPure],
        ["Fx", fx, ref.Fx],
        ["Fy", fy, ref.Fy],
      ] as const) {
        const relErr = Math.abs(actual - expected) / Math.max(Math.abs(expected), 1.0);
        if (relErr > maxRelErr) maxRelErr = relErr;
        assert.ok(
          relErr < 1e-5,
          `MF-5.2 ${label} parity failed at (${pt.kappa}, ${pt.alpha}, ${pt.Fz}): actual=${actual}, expected=${expected}, relErr=${relErr}`,
        );
      }
    }

    // Load sensitivity check: friction coefficient drops with higher vertical load
    const arenaLow = await flattenModel("PacejkaTire.mo", "PacejkaTire");
    const resLow = simulateArena(arenaLow, {
      startTime: 0,
      stopTime: 1.0,
      step: 0.05,
      parameterOverrides: new Map([["Fz_cmd", 2500.0]]),
      outputStringIds: internIds(arenaLow, ["mu_x", "mu_y"]),
    });
    const arenaHigh = await flattenModel("PacejkaTire.mo", "PacejkaTire");
    const resHigh = simulateArena(arenaHigh, {
      startTime: 0,
      stopTime: 1.0,
      step: 0.05,
      parameterOverrides: new Map([["Fz_cmd", 6500.0]]),
      outputStringIds: internIds(arenaHigh, ["mu_x", "mu_y"]),
    });
    assert.ok(getFinalVal(resLow, "mu_x") > getFinalVal(resHigh, "mu_x"), "Load-sensitive mu_x must decrease with Fz");
    assert.ok(getFinalVal(resLow, "mu_y") > getFinalVal(resHigh, "mu_y"), "Load-sensitive mu_y must decrease with Fz");

    console.log(`  [MF-5.2 Parity] max relative error across 3 operating points = ${maxRelErr.toExponential(3)}`);
  });

  test("3a. Handling Benchmark: Steady-State Circular Cornering Understeer Gradient on Bicycle3DOF & Vehicle7DOF", async () => {
    // Bicycle3DOF constant-speed step-steer sweep
    const L3 = 1.25 + 1.45;
    const vxTarget = 20.0;
    const runSteadySteer3 = async (deltaCmd: number) => {
      const arena = await flattenModel("Bicycle3DOF.mo", "Bicycle3DOF");
      const res = simulateArena(arena, {
        startTime: 0,
        stopTime: 6.0,
        step: 0.02,
        solver: "dopri5",
        parameterOverrides: new Map([
          ["steer_mode", 0.0],
          ["delta_amp", deltaCmd],
          ["vx0", vxTarget],
          ["speed_hold_gain", 1200.0],
        ]),
        outputStringIds: internIds(arena, ["vx", "r", "ay", "delta"]),
      });
      const vx = getFinalVal(res, "vx");
      const r = getFinalVal(res, "r");
      const ay = getFinalVal(res, "ay");
      const delta = getFinalVal(res, "delta");
      return { vx, r, ay, delta };
    };

    const s1 = await runSteadySteer3(0.02);
    const s2 = await runSteadySteer3(0.05);
    const ack1 = (L3 * s1.r) / s1.vx;
    const ack2 = (L3 * s2.r) / s2.vx;
    const kusBicycle = (s2.delta - ack2 - (s1.delta - ack1)) / (s2.ay - s1.ay);
    assert.ok(s2.ay > s1.ay && s1.ay > 1.0, "Steady-state lateral acceleration must increase with steer angle");
    assert.ok(kusBicycle > 0, `Expected positive understeer gradient on Bicycle3DOF, got K_us=${kusBicycle}`);

    // Vehicle7DOF constant-speed step-steer sweep with load transfer
    const L7 = 1.3 + 1.48;
    const runSteadySteer7 = async (deltaCmd: number) => {
      const arena = await flattenModel("Vehicle7DOF.mo", "Vehicle7DOF");
      const res = simulateArena(arena, {
        startTime: 0,
        stopTime: 6.0,
        step: 0.02,
        solver: "dopri5",
        parameterOverrides: new Map([
          ["steer_mode", 0.0],
          ["delta_amp", deltaCmd],
          ["vx0", vxTarget],
          ["speed_hold_gain", 600.0],
        ]),
        outputStringIds: internIds(arena, ["vx", "r", "ay", "delta", "Fz_fl", "Fz_fr"]),
      });
      return {
        vx: getFinalVal(res, "vx"),
        r: getFinalVal(res, "r"),
        ay: getFinalVal(res, "ay"),
        delta: getFinalVal(res, "delta"),
        fzFl: getFinalVal(res, "Fz_fl"),
        fzFr: getFinalVal(res, "Fz_fr"),
      };
    };

    const v1 = await runSteadySteer7(0.02);
    const v2 = await runSteadySteer7(0.05);
    const ack7_1 = (L7 * v1.r) / v1.vx;
    const ack7_2 = (L7 * v2.r) / v2.vx;
    const kus7Dof = (v2.delta - ack7_2 - (v1.delta - ack7_1)) / (v2.ay - v1.ay);
    assert.ok(v2.fzFr > v2.fzFl, "Outer front tire load Fz_fr must exceed inner Fz_fl in left turn");
    assert.ok(kus7Dof > 0, `Expected positive understeer gradient on Vehicle7DOF, got K_us=${kus7Dof}`);

    console.log(
      `  [Understeer] Bicycle3DOF K_us=${(kusBicycle * 9.81 * (180 / Math.PI)).toFixed(3)} deg/g, ` +
        `Vehicle7DOF K_us=${(kus7Dof * 9.81 * (180 / Math.PI)).toFixed(3)} deg/g`,
    );
  });

  test("3b. Stability Benchmark: FMVSS 126 Sine-with-Dwell & ISO 3888-2 Double Lane Change on Vehicle7DOF & Vehicle14DOF", async () => {
    // FMVSS 126 Sine-with-Dwell (steer_mode = 1)
    for (const [file, model] of [
      ["Vehicle7DOF.mo", "Vehicle7DOF"],
      ["Vehicle14DOF.mo", "Vehicle14DOF"],
    ] as const) {
      const arenaSwd = await flattenModel(file, model);
      const resSwd = simulateArena(arenaSwd, {
        startTime: 0,
        stopTime: 5.5,
        step: 0.02,
        solver: "dopri5",
        parameterOverrides: new Map([
          ["steer_mode", 1.0],
          ["delta_amp", 0.048],
          ["vx0", 22.0],
        ]),
      });
      const rTrace = getColumn(resSwd, "r");
      const maxYawRate = Math.max(...rTrace.map((v) => Math.abs(v)));
      const finalYawRate = Math.abs(rTrace[rTrace.length - 1] ?? 0);
      assert.ok(maxYawRate > 0.15, `${model} SWD peak yaw rate too small: ${maxYawRate}`);
      assert.ok(
        finalYawRate < 0.15 * maxYawRate,
        `${model} SWD yaw rate failed to settle: final=${finalYawRate}, peak=${maxYawRate}`,
      );

      // ISO 3888-2 Double Lane Change (steer_mode = 2)
      const arenaDlc = await flattenModel(file, model);
      const resDlc = simulateArena(arenaDlc, {
        startTime: 0,
        stopTime: 6.0,
        step: 0.02,
        solver: "dopri5",
        parameterOverrides: new Map([
          ["steer_mode", 2.0],
          ["delta_amp", 0.055],
          ["vx0", 22.0],
        ]),
      });
      const yTrace = getColumn(resDlc, "Y");
      const rDlc = getColumn(resDlc, "r");
      const maxY = Math.max(...yTrace.map((v) => Math.abs(v)));
      const peakR = Math.max(...rDlc.map((v) => Math.abs(v)));
      const settledR = Math.abs(rDlc[rDlc.length - 1] ?? 0);
      assert.ok(maxY > 1.5, `${model} DLC lateral excursion too small: ${maxY} m`);
      assert.ok(settledR < 0.15 * peakR, `${model} DLC yaw rate failed to damp out: final=${settledR}`);

      if (model === "Vehicle14DOF") {
        const phiTrace = getColumn(resDlc, "phi");
        const maxRoll = Math.max(...phiTrace.map((v) => Math.abs(v)));
        assert.ok(maxRoll > 0.005 && maxRoll < 0.15, `Vehicle14DOF roll angle out of bounds: ${maxRoll} rad`);
        console.log(
          `  [DLC/SWD] ${model}: SWD peak_r=${maxYawRate.toFixed(3)} rad/s, settled_r=${finalYawRate.toFixed(4)} rad/s, DLC max|Y|=${maxY.toFixed(2)} m, max|phi|=${maxRoll.toFixed(4)} rad`,
        );
      } else {
        console.log(
          `  [DLC/SWD] ${model}: SWD peak_r=${maxYawRate.toFixed(3)} rad/s, settled_r=${finalYawRate.toFixed(4)} rad/s, DLC max|Y|=${maxY.toFixed(2)} m`,
        );
      }
    }
  });

  test("4. EV Powertrain & Battery Thermal Verification: SOC monotonicity, 2-RC voltage sag, T_cell rise, ABS slip", async () => {
    const arena = await flattenModel("EvPowertrainThermal.mo", "EvPowertrainThermal");
    const outIds = internIds(arena, [
      "vx",
      "SOC",
      "V_oc",
      "V_term",
      "V_rc1",
      "V_rc2",
      "I_pack",
      "T_cell",
      "T_coolant",
      "kappa",
      "T_motor",
    ]);
    const res = simulateArena(arena, {
      startTime: 0,
      stopTime: 15.0,
      step: 0.02,
      solver: "dopri5",
      outputStringIds: outIds,
    });

    const t = res.t;
    const vx = getColumn(res, "vx");
    const soc = getColumn(res, "SOC");
    const vOc = getColumn(res, "V_oc");
    const vTerm = getColumn(res, "V_term");
    const vRc1 = getColumn(res, "V_rc1");
    const vRc2 = getColumn(res, "V_rc2");
    const tCell = getColumn(res, "T_cell");
    const kappa = getColumn(res, "kappa");

    // Verify SOC strictly decreases during acceleration [0.5s .. 5.5s]
    let socAt05 = 0;
    let socAt55 = 0;
    let socAt92 = 0;
    let socAt115 = 0;
    let maxSag = 0;
    let minRegenOvervoltage = Infinity;

    for (let i = 0; i < t.length; i++) {
      const ti = t[i]!;
      const sag = vOc[i]! - vTerm[i]!;
      if (ti >= 0.5 && ti <= 5.5) {
        if (i > 0 && t[i - 1]! >= 0.5) {
          assert.ok(soc[i]! <= soc[i - 1]! + 1e-9, `SOC must decrease monotonically during accel at t=${ti}`);
        }
        maxSag = Math.max(maxSag, sag);
        assert.ok(sag > 0 && sag < 50.0, `2-RC voltage sag out of physical bounds at t=${ti}: ${sag} V`);
      }
      if (ti >= 9.5 && ti <= 11.5 && vx[i]! > 5.0) {
        if (i > 0 && t[i - 1]! >= 9.5) {
          assert.ok(soc[i]! >= soc[i - 1]! - 1e-9, `SOC must recover during regen braking at t=${ti}`);
        }
        minRegenOvervoltage = Math.min(minRegenOvervoltage, vTerm[i]! - vOc[i]!);
      }
      if (Math.abs(ti - 0.5) < 0.015) socAt05 = soc[i]!;
      if (Math.abs(ti - 5.5) < 0.015) socAt55 = soc[i]!;
      if (Math.abs(ti - 9.2) < 0.015) socAt92 = soc[i]!;
      if (Math.abs(ti - 11.5) < 0.015) socAt115 = soc[i]!;
    }

    assert.ok(socAt55 < socAt05, "SOC must drop over acceleration");
    assert.ok(socAt115 > socAt92, "SOC must increase during regenerative braking");
    assert.ok(minRegenOvervoltage > 0, "Terminal voltage must exceed OCV during regen charging");

    const maxRc1 = Math.max(...vRc1.map((v) => Math.abs(v)));
    const maxRc2 = Math.max(...vRc2.map((v) => Math.abs(v)));
    assert.ok(maxRc1 > 0.05 && maxRc1 < 15.0, `V_rc1 out of bounds: ${maxRc1}`);
    assert.ok(maxRc2 > 0.01 && maxRc2 < 15.0, `V_rc2 out of bounds: ${maxRc2}`);

    const tCellStart = tCell[0]!;
    const tCellEnd = tCell[tCell.length - 1]!;
    assert.ok(tCellEnd > tCellStart + 0.1 && tCellEnd < 40.0, `Cell thermal rise out of bounds: ${tCellEnd} degC`);

    const maxSlip = Math.max(...kappa.map((v) => Math.abs(v)));
    assert.ok(maxSlip < 0.35, `ABS slip limiter failed to bound |kappa|: ${maxSlip}`);

    console.log(
      `  [EV Powertrain] max_sag=${maxSag.toFixed(2)} V, regen_gain=${(socAt115 - socAt92).toFixed(5)}, ` +
        `T_cell=${tCellStart.toFixed(1)}->${tCellEnd.toFixed(2)} degC, max|kappa|=${maxSlip.toFixed(3)}`,
    );
  });

  test("5. Closed-Loop Dry (mu=0.9) vs Wet (mu=0.4) Highway Cut-In AEB: ODD Reachability & STL Falsification", () => {
    const dryXodrXml = fs.readFileSync(path.resolve(pkgRoot, "scenarios/highway_curve_dry.xodr"), "utf8");
    const wetXodrXml = fs.readFileSync(path.resolve(pkgRoot, "scenarios/highway_curve_wet.xodr"), "utf8");
    const xoscXml = fs.readFileSync(path.resolve(pkgRoot, "scenarios/aeb_cutin.xosc"), "utf8");

    const dryRoad = parseOpenDrive(dryXodrXml, "highway_curve_dry.xodr");
    const wetRoad = parseOpenDrive(wetXodrXml, "highway_curve_wet.xodr");
    const dryDiags = lintOpenDrive(dryRoad);
    const wetDiags = lintOpenDrive(wetRoad);
    assert.equal(
      dryDiags.filter((d) => d.severity === "error").length,
      0,
      `Dry XODR lint errors: ${JSON.stringify(dryDiags)}`,
    );
    assert.equal(
      wetDiags.filter((d) => d.severity === "error").length,
      0,
      `Wet XODR lint errors: ${JSON.stringify(wetDiags)}`,
    );

    const scenarioDoc = parseOpenScenario(xoscXml, "aeb_cutin.xosc");
    assert.equal(scenarioDoc.roadNetworkFile, "highway_curve_dry.xodr");

    // Dry road (mu = 0.9): PROVEN_SAFE
    const dryProof = verifyOddReachability(scenarioDoc, {
      egoSpeedRange: [22.0, 24.0],
      initialGapRange: [95.0, 115.0],
      leadSpeedRange: [21.0, 24.0],
      reactionTimeRange: [0.4, 0.5],
      egoBrakingDecelRange: [6.5, 7.5],
      leadBrakingDecelRange: [0.0, 2.5],
      frictionMuRange: [0.9, 0.9],
      roadNetwork: dryRoad,
      duration: 5.0,
      stepSize: 0.1,
    });

    assert.equal(dryProof.verdict, "PROVEN_SAFE");
    assert.ok(dryProof.minFrictionMarginLowerBound >= 0, "Dry road lateral friction margin must be non-negative");
    assert.ok(dryProof.minGapLowerBound > 4.0, "Dry road min gap must exceed collision threshold");

    // Wet road (mu = 0.4): FALSIFIED due to reduced lateral friction & stopping envelope
    const wetProof = verifyOddReachability(scenarioDoc, {
      egoSpeedRange: [22.0, 24.0],
      initialGapRange: [95.0, 115.0],
      leadSpeedRange: [21.0, 24.0],
      reactionTimeRange: [0.4, 0.5],
      egoBrakingDecelRange: [3.2, 3.9],
      leadBrakingDecelRange: [0.0, 2.5],
      frictionMuRange: [0.4, 0.4],
      roadNetwork: wetRoad,
      duration: 5.0,
      stepSize: 0.1,
    });

    assert.equal(wetProof.verdict, "FALSIFIED");
    assert.ok(wetProof.minFrictionMarginLowerBound < 0, "Wet road lateral friction margin must breach < 0");
    assert.ok(wetProof.counterexampleParams !== undefined, "Expected concrete counterexample params on wet road");

    // STL Falsifier on wet curved highway cut-in
    const falsifyRes = falsifyScenario(scenarioDoc, {
      domains: [
        { name: "EgoSpeed", min: 22.0, max: 32.0 },
        { name: "LeadX", min: 35.0, max: 75.0 },
      ],
      roadNetwork: wetRoad,
      frictionMu: 0.4,
      duration: 8.0,
      stepSize: 0.1,
      maxEvaluations: 40,
      seed: 42,
    });

    assert.equal(falsifyRes.status, "FALSIFIED");
    assert.ok(falsifyRes.worstRobustness < 0, `Expected negative STL robustness, got ${falsifyRes.worstRobustness}`);
    assert.ok(falsifyRes.counterexampleXosc !== undefined, "Expected replayable counterexample XOSC");

    console.log(
      `  [ODD & Falsify] Dry: ${dryProof.verdict} (muMargin=${dryProof.minFrictionMarginLowerBound.toFixed(2)} m/s2), ` +
        `Wet: ${wetProof.verdict} (muMargin=${wetProof.minFrictionMarginLowerBound.toFixed(2)} m/s2), ` +
        `Falsifier rho=${falsifyRes.worstRobustness.toFixed(3)}`,
    );
  });

  test("6. SSP 1.0 & FMI 3.0 Export Verification: clean VehicleSystem.ssd lint and modelDescription.xml generation", async () => {
    const ssdXml = fs.readFileSync(path.resolve(pkgRoot, "ssp/VehicleSystem.ssd"), "utf8");
    const ssdDiags = lintSsd(ssdXml);
    assert.equal(ssdDiags.length, 0, `Expected zero SSP lint errors, got: ${JSON.stringify(ssdDiags)}`);

    const ssdSystem = parseSsd(ssdXml);
    assert.equal(ssdSystem.name, "VehicleSystem");
    assert.equal(ssdSystem.components.length, 3);
    assert.equal(ssdSystem.connections.length, 18);

    for (const [file, model] of [
      ["Bicycle3DOF.mo", "Bicycle3DOF"],
      ["EvPowertrainThermal.mo", "EvPowertrainThermal"],
    ] as const) {
      const arena = await flattenModel(file, model);
      const fmi3 = generateFmi3(arena, {
        modelIdentifier: model,
        author: "ModelScript",
        startTime: 0.0,
        stopTime: model === "Bicycle3DOF" ? 6.0 : 15.0,
        stepSize: 0.01,
      });

      assert.ok(fmi3.modelDescriptionXml.includes('fmiVersion="3.0"'), `${model} must emit FMI 3.0 XML`);
      assert.ok(fmi3.modelDescriptionXml.includes("<ModelVariables>"), `${model} must include ModelVariables`);
      assert.ok(fmi3.modelDescriptionXml.includes("<Float64"), `${model} must use FMI 3.0 Float64 type`);
      assert.ok(fmi3.modelDescriptionXml.includes("<ModelStructure>"), `${model} must include ModelStructure`);
      assert.ok(fmi3.modelStructure.derivatives.length > 0, `${model} must expose continuous state derivatives`);

      console.log(
        `  [SSP/FMI3] ${model}: vars=${fmi3.variables.length}, derivatives=${fmi3.modelStructure.derivatives.length}, ` +
          `outputs=${fmi3.modelStructure.outputs.length}, xmlBytes=${fmi3.modelDescriptionXml.length}`,
      );
    }
  });
});
