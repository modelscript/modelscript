// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parseSourceToPolyglotNode } from "../src/commands/polyglot.js";

describe("Polyglot CLI Command Suite (`msx polyglot`)", () => {
  const scratchDir = path.resolve(import.meta.dirname, "scratch_polyglot");
  const distCliPath = path.resolve(import.meta.dirname, "../dist/main.js");
  const hasDist = fs.existsSync(distCliPath);
  const cliPath = hasDist ? distCliPath : path.resolve(import.meta.dirname, "../src/main.ts");
  const tsxBin = hasDist ? process.execPath : path.resolve(import.meta.dirname, "../../../node_modules/.bin/tsx");

  // Setup scratch fixtures
  if (!fs.existsSync(scratchDir)) {
    fs.mkdirSync(scratchDir, { recursive: true });
  }

  const sampleMoPath = path.join(scratchDir, "DroneMotor.mo");
  const sampleSysmlPath = path.join(scratchDir, "FlightController.sysml");
  const sampleScadPath = path.join(scratchDir, "PropellerGuard.scad");
  const sampleStepPath = path.join(scratchDir, "MotorChassis.step");

  fs.writeFileSync(
    sampleMoPath,
    `model DroneMotor
  parameter Real torque = 2.5;
  parameter Real maxRpm = 12000.0;
  Real voltage;
  Real current;
  part motor: FlightControl::FlightController;
  Real speed annotation(__modelscript(thread="FlightControl::FlightController::sampleRate"));
  part rotor annotation(CAD(uri="cad://MotorChassis.step", part="rotor_assembly"));
equation
  torque = 0.05 * current;
end DroneMotor;`,
    "utf-8",
  );

  fs.writeFileSync(
    sampleSysmlPath,
    `package FlightControl {
  part def FlightController {
    attribute sampleRate: Real = 500.0;
    attribute isFailsafeActive: Boolean = false;
    port telemetryPort: Real;
    attribute cadPart = "cad://MotorChassis.step#100";
  }
}`,
    "utf-8",
  );

  fs.writeFileSync(
    sampleStepPath,
    `ISO-10303-21;
HEADER;
ENDSEC;
DATA;
#100 = PRODUCT('motor_chassis', 'Motor CAD Model', '', (#101));
#200 = PRODUCT('rotor_assembly', 'Rotor CAD Part', '', (#201));
ENDSEC;
END-ISO-10303-21;
`,
    "utf-8",
  );

  fs.writeFileSync(
    sampleScadPath,
    `// Parametric Propeller Guard
outer_radius = 135.0;
wall_thickness = 3.2;

module PropellerGuard() {
  cylinder(r = outer_radius, h = wall_thickness);
  cube([outer_radius * 2, outer_radius * 2, wall_thickness]);
}

PropellerGuard();`,
    "utf-8",
  );

  it("should correctly parse Modelica source into PolyglotNode", () => {
    const node = parseSourceToPolyglotNode(sampleMoPath);
    assert.strictEqual(node.name, "DroneMotor");
    assert.ok(node.attributes && node.attributes.length >= 2);
    const torqueAttr = node.attributes.find((a) => a.name === "torque");
    assert.ok(torqueAttr);
    assert.strictEqual(torqueAttr.value, "2.5");
  });

  it("should correctly parse SysML v2 source into PolyglotNode", () => {
    const node = parseSourceToPolyglotNode(sampleSysmlPath);
    assert.strictEqual(node.name, "FlightController");
    assert.ok(node.attributes && node.attributes.length >= 1);
    const rateAttr = node.attributes.find((a) => a.name === "sampleRate");
    assert.ok(rateAttr);
    assert.strictEqual(rateAttr.value, "500.0");
  });

  it("should correctly parse OpenSCAD source into PolyglotNode", () => {
    const node = parseSourceToPolyglotNode(sampleScadPath);
    assert.strictEqual(node.name, "PropellerGuard");
    assert.ok(node.attributes && node.attributes.length >= 2);
    const rAttr = node.attributes.find((a) => a.name === "outer_radius");
    assert.ok(rAttr);
    assert.strictEqual(rAttr.value, "135.0");
    assert.ok(node.components && node.components.length >= 2);
  });

  it("should execute `msx polyglot verify` across all 8 polyglot domains", () => {
    const stdout = execFileSync(tsxBin, [cliPath, "polyglot", "verify"], {
      encoding: "utf-8",
      timeout: 60000,
    });
    assert.ok(stdout.includes("ModelScript Polyglot TGG Formal Confluence"));
    assert.ok(stdout.includes("Modelica"));
    assert.ok(stdout.includes("SysML v2"));
    assert.ok(stdout.includes("OpenSCAD"));
    assert.ok(stdout.includes("STEP CAD"));
    assert.ok(stdout.includes("Total Registered Rules"));
    assert.ok(stdout.includes("Formal confluence and bidirectional consistency verified successfully"));
  });

  it("should project Modelica model to SysML v2 via CLI `msx polyglot project`", () => {
    const outPath = path.join(scratchDir, "DroneMotor_Projected.sysml");
    const stdout = execFileSync(
      tsxBin,
      [cliPath, "polyglot", "project", sampleMoPath, "--target=sysml2", `--out=${outPath}`],
      { encoding: "utf-8", timeout: 60000 },
    );
    assert.ok(stdout.includes("✔ Projected"));
    assert.ok(fs.existsSync(outPath));

    const generated = fs.readFileSync(outPath, "utf-8");
    assert.ok(generated.includes("part def DroneMotor"));
    assert.ok(generated.includes("attribute torque: Real = 2.5;"));
  });

  it("should project SysML v2 to OWL 2 ontology via CLI `msx polyglot project`", () => {
    const outPath = path.join(scratchDir, "FlightController_Projected.owl");
    const stdout = execFileSync(
      tsxBin,
      [cliPath, "polyglot", "project", sampleSysmlPath, "--target=owl2", `--out=${outPath}`],
      { encoding: "utf-8", timeout: 60000 },
    );
    assert.ok(stdout.includes("✔ Projected"));
    assert.ok(fs.existsSync(outPath));

    const generated = fs.readFileSync(outPath, "utf-8");
    assert.ok(generated.includes("Declaration(Class(:FlightController))"));
    assert.ok(generated.includes("DataPropertyAssertion(:has_sampleRate"));
  });

  it("should project OpenSCAD to STEP CAD via CLI `msx polyglot project`", () => {
    const outPath = path.join(scratchDir, "PropellerGuard_Projected.step");
    const stdout = execFileSync(
      tsxBin,
      [cliPath, "polyglot", "project", sampleScadPath, "--target=step", `--out=${outPath}`],
      { encoding: "utf-8", timeout: 60000 },
    );
    assert.ok(stdout.includes("✔ Projected"));
    assert.ok(fs.existsSync(outPath));

    const generated = fs.readFileSync(outPath, "utf-8");
    assert.ok(generated.includes("ISO-10303-21"));
    assert.ok(generated.includes("PRODUCT('PropellerGuard'"));
  });

  it("should project Modelica to CSV parameter specs via CLI `msx polyglot project`", () => {
    const outPath = path.join(scratchDir, "DroneMotor_Specs.csv");
    const stdout = execFileSync(
      tsxBin,
      [cliPath, "polyglot", "project", sampleMoPath, "--target=csv", `--out=${outPath}`],
      { encoding: "utf-8", timeout: 60000 },
    );
    assert.ok(stdout.includes("✔ Projected"));
    assert.ok(fs.existsSync(outPath));

    const generated = fs.readFileSync(outPath, "utf-8");
    assert.ok(generated.includes("Name,Type,Value,Category"));
    assert.ok(generated.includes("torque,Real,2.5,attribute"));
  });

  it("should inspect digital thread alignment graph via `msx polyglot thread`", () => {
    const stdout = execFileSync(tsxBin, [cliPath, "polyglot", "thread", sampleMoPath], {
      encoding: "utf-8",
      timeout: 60000,
    });
    assert.ok(stdout.includes("Digital Thread Alignment for 'DroneMotor.mo'"));
    assert.ok(stdout.includes("Primary Node:   DroneMotor"));
    assert.ok(stdout.includes("SysML v2:"));
    assert.ok(stdout.includes("Modelica:"));
    assert.ok(stdout.includes("CAD (STEP):"));
    assert.ok(stdout.includes("Requirements:"));
    assert.ok(stdout.includes("SYNCHRONIZED"));
  });

  it("should query cross-domain symbol resolution and digital thread links via `msx polyglot query`", () => {
    const stdout = execFileSync(
      tsxBin,
      [cliPath, "polyglot", "query", "FlightControl::FlightController", `--workspace=${scratchDir}`],
      { encoding: "utf-8", timeout: 60000 },
    );
    assert.ok(stdout.includes("Polyglot Cross-Language Symbol Query"));
    assert.ok(stdout.includes("Resolved Symbol: FlightController (Definition)"));
    assert.ok(stdout.includes("Language Domain: SysML v2"));
    assert.ok(stdout.includes("Digital Thread Links & Counterparts"));
  });

  it("should query cross-domain symbol and return JSON via `msx polyglot query --json`", () => {
    const stdout = execFileSync(
      tsxBin,
      [cliPath, "polyglot", "query", "FlightControl::FlightController", `--workspace=${scratchDir}`, "--json"],
      { encoding: "utf-8", timeout: 60000 },
    );
    const parsed = JSON.parse(stdout);
    assert.strictEqual(parsed.target, "FlightControl::FlightController");
    assert.strictEqual(parsed.resolved.name, "FlightController");
    assert.strictEqual(parsed.resolved.domain, "SysML v2");
    assert.ok(Array.isArray(parsed.twins));
  });

  it("should verify digital thread consistency and parity via `msx polyglot check-threads`", () => {
    const stdout = execFileSync(tsxBin, [cliPath, "polyglot", "check-threads", `--workspace=${scratchDir}`], {
      encoding: "utf-8",
      timeout: 60000,
    });
    assert.ok(stdout.includes("Polyglot Digital Thread & Parity Verification"));
    assert.ok(stdout.includes("DroneMotor"));
    assert.ok(stdout.includes("FlightController"));
    assert.ok(stdout.includes("Summary:"));
    assert.ok(stdout.includes("verified"));
  });

  it("should export unified polyglot symbol index into SQLite via `msx polyglot index`", () => {
    const dbPath = path.join(scratchDir, "polyglot-salsa.db");
    const stdout = execFileSync(
      tsxBin,
      [cliPath, "polyglot", "index", `--workspace=${scratchDir}`, `--out=${dbPath}`],
      { encoding: "utf-8", timeout: 60000 },
    );
    assert.ok(stdout.includes("Polyglot Package Index Generation"));
    assert.ok(stdout.includes("Exported sqlite index"));
    assert.ok(fs.existsSync(dbPath));
    assert.ok(fs.statSync(dbPath).size > 0);
  });

  it("should snapshot and verify digital thread lockfiles via `thread --snapshot` and `check-threads --baseline`", () => {
    const lockWsDir = path.join(scratchDir, "lockfile_ws");
    fs.mkdirSync(lockWsDir, { recursive: true });

    const sysmlPath = path.join(lockWsDir, "Actuator.sysml");
    const moPath = path.join(lockWsDir, "ActuatorModel.mo");
    const threadsPath = path.join(lockWsDir, "workspace.threads");
    const lockPath = path.join(lockWsDir, "modelscript.threads.lock");

    fs.writeFileSync(
      sysmlPath,
      `package ActuatorSpec {
  part def Actuator {
    attribute torque: Real = 2.5;
  }
  requirement def MaxTorqueReq {
    subject a : Actuator;
    require constraint { a.torque <= 5.0 }
  }
}
`,
      "utf-8",
    );

    fs.writeFileSync(
      moPath,
      `model ActuatorModel
  parameter Real torque = 2.5;
end ActuatorModel;
`,
      "utf-8",
    );

    fs.writeFileSync(
      threadsPath,
      `ActuatorModel.mo::torque <-> Actuator.sysml::torque [rel=verifies, policy=auto]\n`,
      "utf-8",
    );

    const snapOut = execFileSync(tsxBin, [cliPath, "polyglot", "thread", "--snapshot", lockPath], {
      cwd: lockWsDir,
      encoding: "utf-8",
      timeout: 60000,
    });
    assert.ok(snapOut.includes("Saved digital thread lockfile"));
    assert.ok(fs.existsSync(lockPath));

    const lockfile = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as {
      schemaVersion: number;
      workspaceHash: string;
      links: Array<unknown>;
    };
    assert.strictEqual(lockfile.schemaVersion, 1);
    assert.ok(Array.isArray(lockfile.links) && lockfile.links.length >= 1);
    assert.ok(typeof lockfile.workspaceHash === "string" && lockfile.workspaceHash.length > 0);

    const cleanOut = execFileSync(tsxBin, [cliPath, "polyglot", "check-threads", "--baseline", lockPath], {
      cwd: lockWsDir,
      encoding: "utf-8",
      timeout: 60000,
    });
    assert.ok(cleanOut.includes("Clean:            YES"));

    // Mutate Modelica parameter to cause value divergence / regression to UNSAT
    fs.writeFileSync(
      moPath,
      `model ActuatorModel
  parameter Real torque = 9.0;
end ActuatorModel;
`,
      "utf-8",
    );

    let failed = false;
    let combinedOutput = "";
    try {
      execFileSync(tsxBin, [cliPath, "polyglot", "check-threads", "--baseline", lockPath, "--strict"], {
        cwd: lockWsDir,
        encoding: "utf-8",
        timeout: 60000,
      });
    } catch (err: unknown) {
      failed = true;
      const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
      assert.ok((e.status ?? 0) !== 0, "Expected non-zero exit code on drift under --strict");
      combinedOutput = `${String(e.stdout ?? "")}\n${String(e.stderr ?? "")}`;
    }
    assert.ok(failed, "Expected `check-threads --baseline --strict` to fail after drift");
    assert.ok(
      combinedOutput.includes("Regressed UNSAT") ||
        combinedOutput.includes("regression") ||
        combinedOutput.includes("UNSAT"),
      `Expected regression output, got: ${combinedOutput}`,
    );
  });

  // Clean up scratch dir
  it("should clean up scratch test artifacts", () => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
    assert.strictEqual(fs.existsSync(scratchDir), false);
  });
});
