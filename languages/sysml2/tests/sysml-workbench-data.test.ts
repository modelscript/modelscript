// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  computeRequirementVerdicts,
  computeStateMachineReplay,
  computeSysmlBomRollup,
  computeTradeStudyPareto,
  extractBrowserVariationSpec,
} from "../src/ui/workbench-data.js";

describe("SysML v2 Browser-Safe Workbench Data Engine", () => {
  it("contains zero Node-only or WASM-FS transitive imports in workbench-data.ts and SysmlPanel.tsx", () => {
    const uiDir = path.resolve(import.meta.dirname, "../src/ui");
    const workbenchSrc = fs.readFileSync(path.join(uiDir, "workbench-data.ts"), "utf-8");
    const panelSrc = fs.readFileSync(path.join(uiDir, "SysmlPanel.tsx"), "utf-8");
    const extractImports = (src: string) =>
      src
        .split("\n")
        .filter((line) => /^\s*import\b/.test(line) || /\bfrom\s+["']/.test(line))
        .join("\n");
    const workbenchImports = extractImports(workbenchSrc);
    const panelImports = extractImports(panelSrc);
    const forbidden = [
      "node:",
      "cst-utils",
      "verification",
      "parametric-margin-verifier",
      "variation-sweep",
      "state-machine-verifier",
      "event-trace-explorer",
    ];
    for (const token of forbidden) {
      assert.ok(!workbenchImports.includes(token), `workbench-data.ts must not import '${token}'`);
      assert.ok(!panelImports.includes(token), `SysmlPanel.tsx must not import '${token}'`);
    }
  });

  it("extracts variation/variant specs cleanly in browser-safe mode", () => {
    const code = `
      package DroneTrade {
        part def Airframe {
          attribute mass = 2.0;
          attribute cost = 500;
        }
        variation part def Config {
          variant lite : Airframe {
            attribute mass = 1.8;
            attribute endurance = [20..30];
          }
          variant heavy : Airframe {
            attribute mass = 3.5;
            attribute cost = 1200;
          }
        }
      }
    `;
    const spec = extractBrowserVariationSpec(code);
    assert.equal(spec.packageName, "DroneTrade");
    assert.equal(spec.variants.length, 2);
    assert.equal(spec.variants[0]?.name, "lite");
    assert.equal(spec.variants[0]?.attributes["mass"], 1.8);
    assert.equal(spec.variants[0]?.attributes["cost"], 500);
    assert.deepEqual(spec.variants[0]?.ranges["endurance"], [20, 30]);
    assert.equal(spec.variants[1]?.name, "heavy");
    assert.equal(spec.variants[1]?.attributes["cost"], 1200);
  });

  it("computes hierarchical BOM rollup with multiplicity, unit normalization, provenance, and missing-leaf flags", () => {
    const code = `
      package RoverSystem {
        part def Wheel {
          attribute mass = 2500 [g];
          attribute power = 0 [W];
          attribute cost = 150 [USD];
          attribute radius = 0.2 [m];
          attribute height = 0.1 [m];
        }
        part def LidarSensor {
          attribute power = 0.02 [kW];
          attribute cost = 900;
          // Intentionally missing mass & dimensions
        }
        part rover {
          part chassis {
            attribute mass = 10 [kg];
            attribute power = 5 [W];
            attribute cost = 400;
            attribute length = 0.8 [m];
            attribute width = 0.5 [m];
            attribute height = 0.2 [m];
          }
          part wheels : Wheel[4];
          part lidar : LidarSensor;
        }
      }
    `;
    const bom = computeSysmlBomRollup(code);
    assert.equal(bom.roots.length, 1);
    const rover = bom.roots[0]!;
    assert.equal(rover.name, "rover");
    assert.equal(rover.mass.provenance, "rolled-up");
    // chassis (10 kg) + 4 * 2.5 kg (10 kg) = 20 kg
    assert.ok(Math.abs((rover.mass.value ?? 0) - 20) < 1e-6);
    // chassis (5 W) + 4 * 0 + lidar (20 W) = 25 W
    assert.ok(Math.abs((rover.power.value ?? 0) - 25) < 1e-6);
    // chassis (400) + 4 * 150 (600) + lidar (900) = 1900 USD
    assert.ok(Math.abs((rover.cost.value ?? 0) - 1900) < 1e-6);
    assert.equal(rover.power.provenance, "rolled-up");

    const wheels = rover.children.find((c) => c.name === "wheels")!;
    assert.equal(wheels.quantity, 4);
    assert.equal(wheels.mass.provenance, "explicit");
    assert.ok(Math.abs((wheels.mass.unitValue ?? 0) - 2.5) < 1e-6);
    assert.ok(Math.abs((wheels.mass.value ?? 0) - 10) < 1e-6);
    assert.ok(Math.abs(wheels.mass.pctOfTotal - 50) < 1e-6);
    assert.ok((wheels.volume.value ?? 0) > 0);

    const lidar = rover.children.find((c) => c.name === "lidar")!;
    assert.equal(lidar.mass.provenance, "missing");
    assert.equal(lidar.mass.value, null);
    assert.ok(lidar.missingLeafCount > 0);
    assert.ok(rover.missingLeafCount >= lidar.missingLeafCount);
    assert.equal(bom.totals.hasMissingData, true);
    assert.ok(bom.totals.missingDataCount > 0);
  });

  it("evaluates requirement verdicts: satisfied, violated, vacuous, and indeterminate with missingInputs", () => {
    const code = `
      package Satellite {
        part def Payload {
          attribute mass = 12 [kg];
          attribute power = 140 [W];
          attribute temp = 45;
          attribute mode = 0;
        }
        part payload : Payload;

        requirement <'REQ-1'> MaxMass {
          doc /* Keep payload <= 15 kg */
          require constraint { mass <= 15 [kg] }
        }
        requirement <'REQ-2'> PowerCap {
          doc /* Power under 100 W */
          require constraint { power <= 100 [W] }
        }
        requirement <'REQ-3'> MissingSensor {
          doc /* Thermal margin check */
          require constraint { radiatorTemp <= maxRadiatorTemp }
        }
        requirement <'REQ-4'> VacuousMode {
          assume constraint { mode == 1 }
          require constraint { power <= 10 }
        }
        requirement <'REQ-5'> NoConstraint {
          doc /* Placeholder */
        }

        satisfy MaxMass by payload;
        satisfy PowerCap by payload;
        satisfy VacuousMode by payload;
      }
    `;
    const verdicts = computeRequirementVerdicts(code);
    assert.equal(verdicts.length, 5);

    const r1 = verdicts.find((v) => v.id === "REQ-1")!;
    assert.equal(r1.verdict, "satisfied");
    assert.equal(r1.vacuous, false);
    assert.equal(r1.actualValue, 12);
    assert.equal(r1.limitValue, 15);
    assert.equal(r1.margin, 3);
    assert.equal(r1.unit, "kg");
    assert.deepEqual(r1.missingInputs, []);

    const r2 = verdicts.find((v) => v.id === "REQ-2")!;
    assert.equal(r2.verdict, "violated");
    assert.equal(r2.actualValue, 140);
    assert.equal(r2.limitValue, 100);
    assert.equal(r2.margin, -40);
    assert.equal(r2.unit, "W");

    const r3 = verdicts.find((v) => v.id === "REQ-3")!;
    assert.equal(r3.verdict, "indeterminate");
    assert.deepEqual(r3.missingInputs, ["maxRadiatorTemp", "radiatorTemp"]);

    const r4 = verdicts.find((v) => v.id === "REQ-4")!;
    assert.equal(r4.verdict, "satisfied");
    assert.equal(r4.vacuous, true);

    const r5 = verdicts.find((v) => v.id === "REQ-5")!;
    assert.equal(r5.verdict, "indeterminate");
    assert.deepEqual(r5.missingInputs, ["<no constraint>"]);
  });

  it("synthesizes Pareto frontier and TOPSIS ranking capped at maxPoints", () => {
    const code = `
      package DroneStudy {
        analysis def WingTrade {
          attribute span = [1.0..3.0];
          attribute battery = [1.0..3.0];
          attribute totalMass = 1.0 + 0.5 * span + battery;
          attribute endurance = 20.0 * battery + 5.0 * span;

          objective minMass { minimize totalMass; }
          objective maxEndurance { maximize endurance; }

          require constraint { totalMass <= 4.5 }
        }
      }
    `;
    const res = computeTradeStudyPareto(code, 256);
    assert.equal(res.studyName, "WingTrade");
    assert.equal(res.objectives.length, 2);
    assert.ok(res.candidates.length > 0 && res.candidates.length <= 256);
    assert.ok(res.infeasibleCount > 0);
    assert.ok(res.paretoFrontier.length >= 2);
    assert.ok(res.topsisBestId !== null);
    assert.equal(res.paretoFrontier[0]?.id, res.topsisBestId);
    assert.ok((res.paretoFrontier[0]?.topsisScore ?? 0) >= (res.paretoFrontier[1]?.topsisScore ?? 0));

    // Also enforce maxPoints cap strictly
    const capped = computeTradeStudyPareto(code, 16);
    assert.ok(capped.candidates.length <= 16);
  });

  it("replays state machine transitions and re-evaluates requirement verdicts per step", () => {
    const code = `
      package ThermalSystem {
        attribute temp = 22;
        attribute power = 15;

        requirement <'THM-1'> SafeTemp {
          require constraint { temp <= 50 }
        }

        state def ThermalFSM {
          entry; then Idle;
          state Idle {
            entry { temp = 22; power = 15; }
          }
          state HighLoad {
            entry { temp = 45; power = 80; }
          }
          state Overheat {
            entry { temp = 70; power = 120; }
          }

          transition startLoad first Idle accept boost if temp < 30 then HighLoad;
          transition tripHeat first HighLoad accept surge if power >= 80 then Overheat;
          transition cooldown first Overheat if temp > 60 do temp = 22 then Idle;
        }
      }
    `;
    const replay = computeStateMachineReplay(code);
    assert.equal(replay.machineName, "ThermalFSM");
    assert.equal(replay.states.length, 3);
    assert.equal(replay.transitions.length, 3);
    assert.equal(replay.steps.length, 3);

    assert.equal(replay.steps[0]?.state, "Idle");
    assert.equal(replay.steps[0]?.requirementVerdicts[0]?.verdict, "satisfied");
    assert.equal(replay.steps[0]?.requirementVerdicts[0]?.margin, 28);

    assert.equal(replay.steps[1]?.state, "HighLoad");
    assert.equal(replay.steps[1]?.trigger, "boost");
    assert.equal(replay.steps[1]?.requirementVerdicts[0]?.verdict, "satisfied");
    assert.equal(replay.steps[1]?.requirementVerdicts[0]?.margin, 5);

    assert.equal(replay.steps[2]?.state, "Overheat");
    assert.equal(replay.steps[2]?.trigger, "surge");
    assert.equal(replay.steps[2]?.requirementVerdicts[0]?.verdict, "violated");
    assert.equal(replay.steps[2]?.requirementVerdicts[0]?.margin, -20);
  });
});
