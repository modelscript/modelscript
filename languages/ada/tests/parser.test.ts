// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAda } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/ada — Cleanroom Parser", () => {
  it("parses Example 1 (imu_filter.adb) package body, constants, state, and procedure", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-imu-filter", "imu_filter.adb"), "utf8");
    const program = parseAda(src, "imu_filter.adb");

    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.unitName, "IMU_Filter");
    assert.strictEqual(program.unitKind, "package_body");
    assert.strictEqual(program.comments.length, 1);
    assert.strictEqual(program.packages.length, 1);

    const pkg = program.packages[0];
    assert.ok(pkg);
    assert.strictEqual(pkg.name, "IMU_Filter");
    assert.strictEqual(pkg.isBody, true);
    assert.strictEqual(pkg.declarations.length, 3);

    const alpha = pkg.declarations.find((d) => d.name === "Alpha");
    const dt = pkg.declarations.find((d) => d.name === "Dt");
    const pitch = pkg.declarations.find((d) => d.name === "Pitch");
    assert.ok(alpha && alpha.isConstant && alpha.initialValue === 0.98);
    assert.ok(dt && dt.isConstant && dt.initialValue === 0.01);
    assert.ok(pitch && !pitch.isConstant && pitch.initialValue === 0.0);

    assert.strictEqual(pkg.subprograms.length, 1);
    const updateProc = pkg.subprograms[0];
    assert.ok(updateProc);
    assert.strictEqual(updateProc.name, "Update");
    assert.strictEqual(updateProc.kind, "procedure");
    assert.strictEqual(updateProc.isSpecOnly, false);
    assert.strictEqual(updateProc.params.length, 2);
    assert.strictEqual(updateProc.params[0]?.name, "Gyro_Rate");
    assert.strictEqual(updateProc.params[0]?.mode, "in");
    assert.strictEqual(updateProc.params[1]?.name, "Accel_Angle");
    assert.strictEqual(updateProc.statements.length, 1);
    assert.strictEqual(updateProc.statements[0]?.kind, "assignment");
  });

  it("parses Example 2 (flight_ctrl.ads) package spec, digits/range type, and spec procedure", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-flight-control", "flight_ctrl.ads"), "utf8");
    const program = parseAda(src, "flight_ctrl.ads");

    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.unitName, "Flight_Ctrl");
    assert.strictEqual(program.unitKind, "package_spec");

    const pkg = program.packages[0];
    assert.ok(pkg);
    assert.strictEqual(pkg.isBody, false);
    assert.strictEqual(pkg.typeDecls.length, 1);

    const angleType = pkg.typeDecls[0];
    assert.ok(angleType);
    assert.strictEqual(angleType.name, "Angle_Deg");
    assert.strictEqual(angleType.digits, 6);
    assert.strictEqual(angleType.rangeLow, -180.0);
    assert.strictEqual(angleType.rangeHigh, 180.0);

    const maxRoll = pkg.declarations[0];
    assert.ok(maxRoll);
    assert.strictEqual(maxRoll.name, "Max_Roll");
    assert.strictEqual(maxRoll.isConstant, true);
    assert.strictEqual(maxRoll.typeName, "Angle_Deg");
    assert.strictEqual(maxRoll.initialValue, 45.0);

    assert.strictEqual(pkg.subprograms.length, 1);
    const stepProc = pkg.subprograms[0];
    assert.ok(stepProc);
    assert.strictEqual(stepProc.name, "Step_Autopilot");
    assert.strictEqual(stepProc.isSpecOnly, true);
    assert.strictEqual(stepProc.params[0]?.name, "Target_Roll");
  });

  it("parses with/use clauses, task/protected units, and functions", () => {
    const src = `
      with Ada.Text_IO;
      use Ada.Text_IO;
      package Telemetry is
        protected Bus_Lock is
          procedure Lock;
        end Bus_Lock;
        function Clamp (X : in Float) return Float;
      end Telemetry;
    `;
    const program = parseAda(src, "telemetry.ads");
    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.contextClauses.length, 2);
    assert.strictEqual(program.packages[0]?.tasks.length, 1);
    assert.strictEqual(program.packages[0]?.tasks[0]?.kind, "protected");
    assert.strictEqual(program.packages[0]?.subprograms[0]?.kind, "function");
    assert.strictEqual(program.packages[0]?.subprograms[0]?.returnType, "Float");
  });
});
