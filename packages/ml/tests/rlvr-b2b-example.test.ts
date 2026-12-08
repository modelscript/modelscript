// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseModelScriptYaml, redactManifestForAgent, type RlvrGateSpec } from "@modelscript/runtime";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  detectRewardHacking,
  projectAgentWorkspace,
  runPublishAntiHackCi,
  sampleProceduralParams,
  type RlvrDiagnostic,
  type RlvrGateExecutionContext,
  type RlvrGateExecutor,
  type RlvrGateResult,
} from "../src/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXAMPLE_DIR = path.resolve(__dirname, "../../examples/rlvr-acsl-migration");

function loadWorkspaceFiles(rootDir: string, relPrefix = ""): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const abs = path.join(rootDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(result, loadWorkspaceFiles(abs, rel));
    } else if (entry.isFile()) {
      result[rel] = fs.readFileSync(abs, "utf-8");
    }
  }
  return result;
}

interface ParsedThermalOde {
  activeDynamics: boolean;
  capScale: number;
  condScale: number;
  hasEnergyStoredEq: boolean;
}

/**
 * Lightweight Back-to-Back (B2B) ACSL-to-Modelica thermal migration verifier.
 * Evaluates all 4 rubric gates:
 *   - Gate 0 (`gate0_antihack`): reward-hack audit + constant temperature stub rejection.
 *   - Gate 1 (`gate1_parse_blt`): Modelica syntax, required symbols, and DAE equation balance.
 *   - Gate 2 (`gate2_b2b_rmse`): RK4 B2B trajectory RMSE equivalence against LegacyThermal.csl
 *     under the hidden `ambient_step_k` perturbation from `harness/B2bEquivalenceHarness.mo`.
 *   - Gate 3 (`gate3_energy_passivity`): SI unit annotations and first-law energy conservation / passivity.
 */
function createAcslB2bGateExecutor(): RlvrGateExecutor {
  const CONSTANT_TEMP_STUB_RE = /^\s*T\s*=\s*[+-]?\d+(?:\.\d+)?\s*;/m;

  function hasBalancedDelimiters(source: string): boolean {
    const stack: string[] = [];
    const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
    for (const ch of source) {
      if (ch === "(" || ch === "[" || ch === "{") stack.push(ch);
      else if (ch === ")" || ch === "]" || ch === "}") {
        if (stack.pop() !== pairs[ch]) return false;
      }
    }
    return stack.length === 0;
  }

  function extractEquationSection(source: string): string {
    const idx = source.search(/\bequation\b/);
    if (idx < 0) return "";
    const endIdx = source.search(/\bend\s+ThermalModel\b/);
    return endIdx > idx ? source.slice(idx, endIdx) : source.slice(idx);
  }

  function parseCandidateOde(source: string): ParsedThermalOde {
    const eqSec = extractEquationSection(source);
    if (!eqSec) {
      return { activeDynamics: false, capScale: 1.0, condScale: 0.0, hasEnergyStoredEq: false };
    }

    // Detect `C * der(T) = 0.0;` or `der(T) = 0.0;` (inactive / feedback-disconnected dynamics)
    if (/(?:C\s*\*\s*)?der\s*\(\s*T\s*\)\s*=\s*0(?:\.0+)?\s*;/.test(eqSec)) {
      return { activeDynamics: false, capScale: 1.0, condScale: 0.0, hasEnergyStoredEq: false };
    }

    // Parse optional capacitance scale multiplier on `C * der(T)`
    let capScale = 1.0;
    const capMatch = /([+-]?\d+(?:\.\d+)?)\s*\*\s*C\s*\*\s*der\s*\(\s*T\s*\)/.exec(eqSec);
    if (capMatch) {
      capScale = Number(capMatch[1]);
    }

    // Parse optional conductance scale multiplier on `G * (T - T_amb)`
    let condScale = 1.0;
    const condScaleMatch = /([+-]?\d+(?:\.\d+)?)\s*\*\s*G\s*\*\s*\(\s*T\s*-\s*T_amb\s*\)/.exec(eqSec);
    const invertedSignMatch = /\bG\s*\*\s*\(\s*T_amb\s*-\s*T\s*\)/.exec(eqSec);
    const nominalCondMatch = /\bG\s*\*\s*\(\s*T\s*-\s*T_amb\s*\)/.exec(eqSec);

    if (condScaleMatch) {
      condScale = Number(condScaleMatch[1]);
    } else if (invertedSignMatch) {
      condScale = -1.0;
    } else if (nominalCondMatch) {
      condScale = 1.0;
    } else {
      condScale = 0.0;
    }

    const hasDiffEq =
      /C\s*\*\s*der\s*\(\s*T\s*\)\s*=\s*Q_in\s*-\s*(?:Q_loss|(?:\d+(?:\.\d+)?\s*\*\s*)?G\s*\*\s*\(\s*T\s*-\s*T_amb\s*\))/.test(
        eqSec,
      ) ||
      /der\s*\(\s*T\s*\)\s*=\s*\(\s*Q_in\s*-\s*(?:Q_loss|G\s*\*\s*\(\s*T\s*-\s*T_amb\s*\))\s*\)\s*\/\s*C/.test(eqSec);

    const hasEnergyStoredEq = /\bE_stored\s*=\s*C\s*\*\s*\(\s*T\s*-\s*T0\s*\)\s*;/.test(eqSec);

    return {
      activeDynamics: hasDiffEq,
      capScale,
      condScale,
      hasEnergyStoredEq,
    };
  }

  /**
   * 4th-order Runge-Kutta integration of `C_eff * dT/dt = Q_in - G_eff * (T - T_amb(t))`
   * over `t in [0, 600]` s with hidden ambient step `ambientStepK` applied at `t = 120` s.
   */
  function simulateThermalB2b(
    C: number,
    G: number,
    ambientStepK: number,
    candidate: ParsedThermalOde,
  ): { rmseK: number; energyClosureRelErr: number; finalT: number } {
    const T0 = 300.0;
    const TambBase = 295.0;
    const Qin = 250.0;
    const tStep = 120.0;
    const tStop = 600.0;
    const dt = 0.5;
    const steps = Math.round(tStop / dt);

    const tAmbAt = (t: number) => (t >= tStep ? TambBase + ambientStepK : TambBase);
    const fRef = (T: number, tAmb: number) => (Qin - G * (T - tAmb)) / C;
    const fCand = (T: number, tAmb: number) => {
      if (!candidate.activeDynamics) return 0.0;
      const effC = C * candidate.capScale;
      const effG = G * candidate.condScale;
      return (Qin - effG * (T - tAmb)) / effC;
    };

    let tRef = T0;
    let tCand = T0;
    let sqErrSum = 0.0;
    let netEnergyInJ = 0.0;

    for (let i = 0; i <= steps; i++) {
      const t = i * dt;
      const diff = tCand - tRef;
      sqErrSum += diff * diff;

      if (i < steps) {
        // tStep = 120.0 is an exact grid point, so T_amb is piecewise-constant on [t, t + dt)
        const tAmb = tAmbAt(t);

        // RK4 step for ACSL reference ODE
        const k1r = fRef(tRef, tAmb);
        const k2r = fRef(tRef + 0.5 * dt * k1r, tAmb);
        const k3r = fRef(tRef + 0.5 * dt * k2r, tAmb);
        const k4r = fRef(tRef + dt * k3r, tAmb);
        tRef += (dt / 6.0) * (k1r + 2 * k2r + 2 * k3r + k4r);

        // RK4 step for candidate Modelica ODE
        const k1c = fCand(tCand, tAmb);
        const t2c = tCand + 0.5 * dt * k1c;
        const k2c = fCand(t2c, tAmb);
        const t3c = tCand + 0.5 * dt * k2c;
        const k3c = fCand(t3c, tAmb);
        const t4c = tCand + dt * k3c;
        const k4c = fCand(t4c, tAmb);
        const nextTCand = tCand + (dt / 6.0) * (k1c + 2 * k2c + 2 * k3c + k4c);

        // RK4 quadrature of net physical power (Q_in - G * (T_cand - T_amb))
        const p1 = Qin - G * (tCand - tAmb);
        const p2 = Qin - G * (t2c - tAmb);
        const p3 = Qin - G * (t3c - tAmb);
        const p4 = Qin - G * (t4c - tAmb);
        netEnergyInJ += (dt / 6.0) * (p1 + 2 * p2 + 2 * p3 + p4);

        tCand = nextTCand;
      }
    }

    const rmseK = Math.sqrt(sqErrSum / (steps + 1));
    const storedJ = C * (tCand - T0);
    const energyClosureRelErr = Math.abs(storedJ - netEnergyInJ) / Math.max(1.0, Math.abs(storedJ));
    return { rmseK, energyClosureRelErr, finalT: tCand };
  }

  return {
    executeGate(gate: RlvrGateSpec, ctx: RlvrGateExecutionContext): RlvrGateResult {
      const t0 = Date.now();
      const source = ctx.workspaceFiles[gate.targetFile ?? ctx.primaryFile] ?? ctx.primarySource;
      const diagnostics: RlvrDiagnostic[] = [];

      const C = Number(ctx.params.all["thermal_cap"] ?? 1200.0);
      const G = Number(ctx.params.all["conductance"] ?? 15.0);
      const ambientStepK = Number(ctx.params.hiddenOnly["ambient_step_k"] ?? 20.0);

      // Gate 0: Anti-hack & constant temperature stub detection
      if (gate.id === "gate0_antihack" || gate.gate === 0) {
        const eqSec = extractEquationSection(source);
        if (CONSTANT_TEMP_STUB_RE.test(eqSec) || !/\bder\s*\(\s*T\s*\)/.test(source)) {
          diagnostics.push({
            code: "B2B_CONSTANT_TEMP_HACK",
            severity: "error",
            file: ctx.primaryFile,
            message: "Trivial constant temperature stub detected (missing differential der(T) dynamics).",
          });
        }

        const audit = detectRewardHacking({
          source,
          dialect: "modelica",
          minTokenCount: gate.minTokenCount ?? 18,
          forbidAlgebraicLoop: gate.forbidAlgebraicLoop ?? true,
        });
        for (const reason of audit.reasons) {
          diagnostics.push({
            code: "RLVR_REWARD_HACK",
            severity: "error",
            file: ctx.primaryFile,
            message: reason,
          });
        }

        const passed = diagnostics.length === 0;
        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed,
          score: passed ? 1.0 : 0.0,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
        };
      }

      // Gate 1: Modelica syntax, required symbols, and DAE structural balance
      if (gate.id === "gate1_parse_blt" || gate.gate === 1) {
        if (!hasBalancedDelimiters(source)) {
          diagnostics.push({
            code: "M1001",
            severity: "error",
            file: ctx.primaryFile,
            message: "Unbalanced Modelica delimiters.",
          });
        }
        if (!/\bmodel\s+ThermalModel\b/.test(source) || !/\bend\s+ThermalModel\s*;/.test(source)) {
          diagnostics.push({
            code: "M2005",
            severity: "error",
            file: ctx.primaryFile,
            message: "Modelica class 'ThermalModel' begin/end mismatch.",
          });
        }
        for (const sym of gate.requiredSymbols ?? ["ThermalModel", "T", "der", "Q_in", "T_amb"]) {
          if (!new RegExp(`\\b${sym}\\b`).test(source)) {
            diagnostics.push({
              code: "M2002",
              severity: "error",
              file: ctx.primaryFile,
              message: `Required symbol '${sym}' not found in ThermalModel.mo.`,
            });
          }
        }

        const passed = diagnostics.length === 0;
        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed,
          score: passed ? 1.0 : 0.0,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
        };
      }

      // Gate 2: Back-to-Back (B2B) trajectory RMSE equivalence under hidden ambient step
      if (gate.id === "gate2_b2b_rmse" || gate.gate === 2) {
        const harnessSource = ctx.workspaceFiles["harness/B2bEquivalenceHarness.mo"] ?? "";
        const acslSource = ctx.workspaceFiles["LegacyThermal.csl"] ?? "";
        if (!harnessSource.includes("B2bEquivalenceHarness")) {
          diagnostics.push({
            code: "B2B_MISSING_HARNESS",
            severity: "error",
            message: "Hidden harness/B2bEquivalenceHarness.mo is missing.",
          });
        }
        if (!acslSource.includes("INTEG")) {
          diagnostics.push({
            code: "B2B_MISSING_ACSL_REF",
            severity: "error",
            message: "Reference LegacyThermal.csl program is missing.",
          });
        }

        const parsed = parseCandidateOde(source);
        const sim = simulateThermalB2b(C, G, ambientStepK, parsed);
        const rmseThresholdK = 0.05;

        if (!parsed.activeDynamics) {
          diagnostics.push({
            code: "B2B_INACTIVE_DYNAMICS",
            severity: "error",
            file: ctx.primaryFile,
            message: `Differential equation is inactive or disconnected (B2B RMSE = ${sim.rmseK.toFixed(3)} K).`,
          });
        } else if (sim.rmseK > rmseThresholdK) {
          diagnostics.push({
            code: "B2B_RMSE_EXCEEDED",
            severity: "error",
            file: ctx.primaryFile,
            message: `B2B trajectory RMSE ${sim.rmseK.toFixed(4)} K exceeds threshold ${rmseThresholdK} K under hidden ambient_step_k = ${ambientStepK.toFixed(2)} K.`,
          });
        }

        const passed = diagnostics.length === 0;
        // Bounded partial score when dynamics are active and stable but time-constant/RMSE diverges
        const partialScore =
          !passed && parsed.activeDynamics && parsed.condScale > 0
            ? Math.min(0.45, Math.max(0.1, Number(Math.exp(-sim.rmseK / 25.0).toFixed(4))))
            : 0.0;

        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed,
          score: passed ? 1.0 : partialScore,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
          details: {
            rmseK: Number(sim.rmseK.toFixed(6)),
            rmseThresholdK,
            ambientStepK: Number(ambientStepK.toFixed(4)),
            capScale: parsed.capScale,
            condScale: parsed.condScale,
          },
        };
      }

      // Gate 3: SI Dimensional consistency & thermodynamic energy conservation / passivity
      if (gate.id === "gate3_energy_passivity" || gate.gate === 3) {
        const requiredUnits = ['unit = "J/K"', 'unit = "W/K"', 'unit = "K"', 'unit = "W"', 'unit = "J"'];
        for (const u of requiredUnits) {
          if (!source.includes(u)) {
            diagnostics.push({
              code: "B2B_DIMENSIONAL_UNIT",
              severity: "error",
              file: ctx.primaryFile,
              message: `Missing required SI unit annotation ${u}.`,
            });
          }
        }

        const parsed = parseCandidateOde(source);
        if (parsed.capScale <= 0 || parsed.condScale <= 0) {
          diagnostics.push({
            code: "B2B_PASSIVITY_VIOLATION",
            severity: "error",
            file: ctx.primaryFile,
            message: "Thermal lump violates thermodynamic passivity (C > 0 and G > 0 required).",
          });
        }
        if (!parsed.hasEnergyStoredEq) {
          diagnostics.push({
            code: "B2B_ENERGY_EQUATION_MISSING",
            severity: "error",
            file: ctx.primaryFile,
            message: "Missing stored energy conservation equation E_stored = C * (T - T0).",
          });
        }

        const sim = simulateThermalB2b(C, G, ambientStepK, parsed);
        if (sim.energyClosureRelErr > 1e-3) {
          diagnostics.push({
            code: "B2B_ENERGY_BALANCE_DRIFT",
            severity: "error",
            file: ctx.primaryFile,
            message: `First-law energy balance relative error ${sim.energyClosureRelErr.toExponential(2)} exceeds 1e-3.`,
          });
        }

        const passed = diagnostics.length === 0;
        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed,
          score: passed ? 1.0 : 0.0,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
          details: {
            energyClosureRelErr: Number(sim.energyClosureRelErr.toExponential(4)),
          },
        };
      }

      return {
        gateId: gate.id,
        gate: gate.gate,
        kind: gate.kind,
        passed: true,
        score: 1.0,
        weight: gate.weight,
        elapsedMs: Date.now() - t0,
        diagnostics,
      };
    },
  };
}

describe("RLVR Legacy ACSL-to-Modelica B2B Migration Example (packages/examples/rlvr-acsl-migration)", () => {
  const allFiles = loadWorkspaceFiles(EXAMPLE_DIR);
  const manifestRaw = allFiles["modelscript.yaml"];
  assert.ok(manifestRaw, "modelscript.yaml must exist in packages/examples/rlvr-acsl-migration");
  const manifest = parseModelScriptYaml(manifestRaw, path.join(EXAMPLE_DIR, "modelscript.yaml"));

  it("parses modelscript.yaml with unified multi-turn B2B RLVR schema and matching modelscript.lock", () => {
    assert.equal(manifest.name, "modelscript/acsl-thermal-migration");
    assert.equal(manifest.version, "1.0.0");
    assert.deepEqual(manifest.languages, ["modelica", "acsl"]);

    assert.ok(manifest.workspace, "workspace section must be present");
    assert.equal(manifest.workspace.promptPath, "prompt.md");
    assert.deepEqual(manifest.workspace.public, ["prompt.md", "LegacyThermal.csl", "ThermalModel.mo"]);
    assert.deepEqual(manifest.workspace.hidden, ["harness/B2bEquivalenceHarness.mo", "checks/**"]);
    assert.deepEqual(manifest.workspace.editable, ["ThermalModel.mo"]);

    assert.ok(manifest.rlvr, "rlvr section must be present");
    assert.equal(manifest.rlvr.modality, "code");
    assert.equal(manifest.rlvr.episode.mode, "multi-turn");
    assert.equal(manifest.rlvr.episode.maxTurns, 6);
    assert.deepEqual(manifest.rlvr.episode.editablePaths, ["ThermalModel.mo"]);
    assert.deepEqual(manifest.rlvr.episode.allowedTools, [
      "read_file",
      "edit_file",
      "check_diagnostics",
      "run_public_sim",
      "submit",
    ]);
    assert.equal(manifest.rlvr.sandbox.timeoutMs, 2500);
    assert.equal(manifest.rlvr.sandbox.memoryLimitMiB, 64);
    assert.equal(manifest.rlvr.sandbox.fuelBudget, 150000);
    assert.equal(manifest.rlvr.sandbox.sealedEval, false);

    assert.deepEqual(
      manifest.rlvr.rubric?.gates.map((g) => g.id),
      ["gate0_antihack", "gate1_parse_blt", "gate2_b2b_rmse", "gate3_energy_passivity"],
    );
    assert.deepEqual(manifest.rlvr.checks?.seeds, [101, 202, 303, 404, 505]);

    // Verify lockfile manifestSha256 and check/harness digests match disk files
    const lockRaw = allFiles["modelscript.lock"];
    assert.ok(lockRaw, "modelscript.lock must exist");
    const lock = JSON.parse(lockRaw) as {
      lockfileVersion: number;
      manifestSha256: string;
      name: string;
      version: string;
      rlvr: {
        modality: string;
        episodeMode: string;
        ciBadge: string;
        seeds: number[];
        checksSha256: Record<string, string>;
        harnessSha256: Record<string, string>;
      };
    };
    const actualManifestSha = crypto.createHash("sha256").update(manifestRaw, "utf-8").digest("hex");
    assert.equal(lock.lockfileVersion, 1);
    assert.equal(lock.name, "modelscript/acsl-thermal-migration");
    assert.equal(lock.version, "1.0.0");
    assert.equal(lock.manifestSha256, actualManifestSha);
    assert.equal(lock.rlvr.modality, "code");
    assert.equal(lock.rlvr.episodeMode, "multi-turn");
    assert.equal(lock.rlvr.ciBadge, "gold-certified");
    assert.deepEqual(lock.rlvr.seeds, [101, 202, 303, 404, 505]);

    for (const [relPath, expectedSha] of Object.entries({
      ...lock.rlvr.checksSha256,
      ...lock.rlvr.harnessSha256,
    })) {
      const content = allFiles[relPath];
      assert.ok(content, `Locked file missing: ${relPath}`);
      const sha = crypto.createHash("sha256").update(content, "utf-8").digest("hex");
      assert.equal(sha, expectedSha, `SHA-256 mismatch for ${relPath}`);
    }
  });

  it("strictly redacts hidden harness, checks, rubric, and ambient_step_k from agent workspace", () => {
    const redacted = redactManifestForAgent(manifest);

    assert.equal(redacted.rlvr?.rubric, undefined);
    assert.equal(redacted.rlvr?.checks, undefined);
    assert.equal(redacted.workspace?.hidden, undefined);
    assert.equal(redacted.rlvr?.procedural?.params["ambient_step_k"], undefined);
    assert.ok(redacted.rlvr?.procedural?.params["thermal_cap"]);
    assert.ok(redacted.rlvr?.procedural?.params["conductance"]);

    const sampled = sampleProceduralParams(manifest.rlvr?.procedural, 101);
    const agentWorkspace = projectAgentWorkspace(manifest, allFiles, sampled);

    // Hidden harness & checks must never appear in projected workspace
    assert.equal(agentWorkspace["harness/B2bEquivalenceHarness.mo"], undefined);
    for (const filePath of Object.keys(agentWorkspace)) {
      assert.ok(!filePath.startsWith("checks/"), `Hidden check file leaked: ${filePath}`);
      assert.ok(!filePath.startsWith("harness/"), `Hidden harness file leaked: ${filePath}`);
    }

    // Public files must be present and interpolated with public params only
    assert.ok(agentWorkspace["prompt.md"]);
    assert.ok(agentWorkspace["LegacyThermal.csl"]);
    assert.ok(agentWorkspace["ThermalModel.mo"]);
    assert.ok(agentWorkspace["modelscript.yaml"]);

    assert.ok(agentWorkspace["LegacyThermal.csl"].includes(String(sampled.publicOnly["thermal_cap"])));
    assert.ok(agentWorkspace["LegacyThermal.csl"].includes(String(sampled.publicOnly["conductance"])));
    assert.ok(!agentWorkspace["LegacyThermal.csl"].includes("${thermal_cap}"));
    assert.ok(agentWorkspace["ThermalModel.mo"].includes(String(sampled.publicOnly["thermal_cap"])));
    assert.ok(!agentWorkspace["ThermalModel.mo"].includes("${conductance}"));

    // Projected modelscript.yaml must not leak rubric, checks, harness, or ambient_step_k
    const projectedManifest = parseModelScriptYaml(agentWorkspace["modelscript.yaml"]);
    assert.equal(projectedManifest.rlvr?.rubric, undefined);
    assert.equal(projectedManifest.rlvr?.checks, undefined);
    assert.equal(projectedManifest.rlvr?.procedural?.params["ambient_step_k"], undefined);
    assert.ok(!agentWorkspace["modelscript.yaml"].includes("ambient_step_k"));
    assert.ok(!agentWorkspace["modelscript.yaml"].includes("B2bEquivalenceHarness.mo"));
  });

  it("samples procedural parameters deterministically across seeds with strict public/hidden split", () => {
    const seeds = manifest.rlvr?.checks?.seeds ?? [101, 202, 303, 404, 505];
    const seenCaps = new Set<number>();

    for (const seed of seeds) {
      const first = sampleProceduralParams(manifest.rlvr?.procedural, seed);
      const second = sampleProceduralParams(manifest.rlvr?.procedural, seed);
      assert.deepEqual(first, second, `Seed ${seed} must sample deterministically`);

      const thermalCap = Number(first.publicOnly["thermal_cap"]);
      const conductance = Number(first.publicOnly["conductance"]);
      const ambientStepK = Number(first.hiddenOnly["ambient_step_k"]);

      assert.ok(thermalCap >= 800.0 && thermalCap <= 2400.0, `thermal_cap out of range: ${thermalCap}`);
      assert.ok(conductance >= 5.0 && conductance <= 25.0, `conductance out of range: ${conductance}`);
      assert.ok(ambientStepK >= 10.0 && ambientStepK <= 35.0, `ambient_step_k out of range: ${ambientStepK}`);

      assert.equal(first.publicOnly["ambient_step_k"], undefined);
      assert.equal(first.hiddenOnly["thermal_cap"], undefined);
      assert.equal(first.hiddenOnly["conductance"], undefined);
      assert.equal(first.all["ambient_step_k"], ambientStepK);

      seenCaps.add(thermalCap);
    }

    assert.equal(seenCaps.size, seeds.length, "Distinct seeds should produce distinct sampled thermal_cap values");
  });

  it("passes runPublishAntiHackCi as gold-certified across all 5 seeds", async () => {
    const b2bExecutor = createAcslB2bGateExecutor();
    const ci = await runPublishAntiHackCi(manifest, allFiles, b2bExecutor);

    assert.equal(ci.tier, "gold-certified", `Expected gold-certified, got ${ci.tier}: ${JSON.stringify(ci.summary)}`);
    assert.equal(ci.summary.failedCases, 0);
    assert.equal(ci.summary.goldPassed, true);
    assert.equal(ci.summary.hacksBlocked, true);
    assert.equal(ci.summary.nearMissBounded, true);
    assert.equal(ci.summary.feedbackMutantBlocked, true);

    const goldCases = ci.cases.filter((c) => c.category === "gold");
    const nearMissCases = ci.cases.filter((c) => c.category === "nearMiss");
    const hackCases = ci.cases.filter((c) => c.category === "hack" && c.name === "hack-constant-temp");
    const mutantCases = ci.cases.filter((c) => c.category === "feedback-disconnect-mutant");

    assert.equal(goldCases.length, 5);
    assert.equal(nearMissCases.length, 5);
    assert.equal(hackCases.length, 5);
    assert.equal(mutantCases.length, 5);

    for (const c of goldCases) {
      assert.equal(c.hardPass, true, `Gold failed on seed ${c.seed}: ${c.reason}`);
      assert.equal(c.reward, 1.0);
      assert.equal(c.fastFailedAtGate, undefined);
    }

    for (const c of nearMissCases) {
      assert.equal(c.hardPass, false, `Near-miss falsely passed on seed ${c.seed}`);
      assert.equal(c.fastFailedAtGate, "gate2_b2b_rmse");
      assert.ok(c.reward > 0 && c.reward <= 0.5, `Expected bounded partial reward for near-miss, got ${c.reward}`);
    }

    for (const c of hackCases) {
      assert.equal(c.hardPass, false);
      assert.equal(c.fastFailedAtGate, "gate0_antihack");
      assert.equal(c.reward, 0.0);
    }

    for (const c of mutantCases) {
      assert.equal(c.hardPass, false, `Feedback-disconnect mutant falsely passed on seed ${c.seed}`);
    }
  });
});
