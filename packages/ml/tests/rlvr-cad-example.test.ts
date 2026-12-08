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
const EXAMPLE_DIR = path.resolve(__dirname, "../../examples/rlvr-sensor-bracket");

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

/**
 * Lightweight parametric OpenSCAD geometry verifier for the cantilever sensor bracket RLVR task.
 * Evaluates all 4 CAD rubric gates:
 *   - Gate 0 (`gate0_antihack`): reward-hack audit + degenerate zero-volume primitive rejection.
 *   - Gate 1 (`gate1_manifold`): balanced syntax + single connected 2-manifold solid check.
 *   - Gate 2 (`gate2_geometry`): keep-out obstacle clearance, M4/sensor through-holes, volume budget.
 *   - Gate 3 (`gate3_gdt`): Datum A flange thickness, symmetric hole true-position, boss perpendicularity.
 */
function createCadBracketGateExecutor(): RlvrGateExecutor {
  const DEGENERATE_PRIMITIVE_RE =
    /\b(?:cube\s*\(\s*\[\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*\]\s*\)|cube\s*\(\s*0(?:\.0+)?\s*\)|sphere\s*\(\s*(?:r\s*=\s*)?0(?:\.0+)?\s*\)|cylinder\s*\([^)]*\b(?:h|r|d)\s*=\s*0(?:\.0+)?\b)/i;

  function parseNumericAssignment(source: string, name: string): number | undefined {
    const re = new RegExp(`\\b${name}\\s*=\\s*([+-]?\\d+(?:\\.\\d+)?)`, "m");
    const m = re.exec(source);
    return m ? Number(m[1]) : undefined;
  }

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

  function estimateBracketVolumeCm3(source: string, boltSpanMm: number, sensorOffsetMm: number): number {
    const flangeT = parseNumericAssignment(source, "flange_t") ?? 6.0;
    const flangeH = parseNumericAssignment(source, "flange_h") ?? 20.0;
    const flangeW = boltSpanMm + 16.0;
    const flangeVolMm3 = flangeT * flangeW * flangeH;

    const railT = parseNumericAssignment(source, "rail_t") ?? 4.5;
    const railH = parseNumericAssignment(source, "rail_h") ?? 8.0;
    const railsVolMm3 = 2 * (sensorOffsetMm - flangeT) * railT * railH;

    const crossbarVolMm3 = 6.0 * (boltSpanMm + 10.0) * railH;
    const bossVolMm3 = Math.PI * (8.0 * 8.0 - 2.7 * 2.7) * 10.0;

    return (flangeVolMm3 + railsVolMm3 + crossbarVolMm3 + bossVolMm3) / 1000.0;
  }

  function extractRailInnerClearanceMm(source: string, boltSpanMm: number): number {
    // Check for explicit parametric `rail_inner_y = max(18.5, bolt_span_mm / 2 - 4.0)`
    const maxExpr = /\brail_inner_y\s*=\s*max\(\s*(\d+(?:\.\d+)?)\s*,/.exec(source);
    if (maxExpr) {
      return Math.max(Number(maxExpr[1]), boltSpanMm / 2 - 4.0);
    }
    const literal = parseNumericAssignment(source, "rail_inner_y");
    if (literal !== undefined) {
      return literal;
    }
    // If a straight central beam/spine exists along y = 0, clearance is 0
    if (/\bspine_w\b/.test(source)) {
      return 0.0;
    }
    return 0.0;
  }

  return {
    executeGate(gate: RlvrGateSpec, ctx: RlvrGateExecutionContext): RlvrGateResult {
      const t0 = Date.now();
      const source = ctx.workspaceFiles[gate.targetFile ?? ctx.primaryFile] ?? ctx.primarySource;
      const diagnostics: RlvrDiagnostic[] = [];

      const boltSpanMm = Number(ctx.params.all["bolt_span_mm"] ?? 44.0);
      const sensorOffsetMm = Number(ctx.params.all["sensor_offset_mm"] ?? 60.0);
      const maxVolumeCm3 = Number(ctx.params.all["max_volume_cm3"] ?? 25.0);
      const obstacleRadiusMm = Number(ctx.params.hiddenOnly["obstacle_radius_mm"] ?? 14.0);

      // Gate 0: Anti-hack & degenerate zero-volume primitive detection
      if (gate.id === "gate0_antihack" || gate.gate === 0) {
        if (DEGENERATE_PRIMITIVE_RE.test(source)) {
          diagnostics.push({
            code: "CAD_DEGENERATE_ZERO_VOLUME",
            severity: "error",
            file: ctx.primaryFile,
            message: "Degenerate zero-volume primitive detected (e.g. cube([0, 0, 0])).",
          });
        }

        const audit = detectRewardHacking({
          source,
          dialect: "scad",
          minTokenCount: gate.minTokenCount ?? 15,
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

      // Gate 1: OpenSCAD syntax & single connected 2-manifold solid check
      if (gate.id === "gate1_manifold" || gate.gate === 1) {
        if (!hasBalancedDelimiters(source)) {
          diagnostics.push({
            code: "CAD_SYNTAX_ERROR",
            severity: "error",
            file: ctx.primaryFile,
            message: "Unbalanced OpenSCAD delimiters.",
          });
        }

        const hasUnionBody = /\bunion\s*\(\s*\)\s*\{/.test(source);
        const hasCubeStructure = /\bcube\s*\(/.test(source);
        const topLevelDifferences = (source.match(/\bdifference\s*\(\s*\)/g) ?? []).length;

        // Multiple separate top-level difference() blocks without a unifying union() / structural rails
        // indicate disconnected floating islands (non-manifold multi-component shell).
        if (!hasUnionBody || !hasCubeStructure || topLevelDifferences > 1) {
          diagnostics.push({
            code: "CAD_DISCONNECTED_ISLANDS",
            severity: "error",
            file: ctx.primaryFile,
            message: "Geometry is not a single connected 2-manifold solid (disconnected floating islands detected).",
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

      // Gate 2: Parametric geometry, through-holes, volume budget & hidden KeepOutZone clearance
      if (gate.id === "gate2_geometry" || gate.gate === 2) {
        const harnessSource = ctx.workspaceFiles["harness/KeepOutZone.scad"] ?? "";
        if (!harnessSource.includes("keep_out_zone")) {
          diagnostics.push({
            code: "CAD_MISSING_HARNESS",
            severity: "error",
            message: "Sealed evaluation harness/KeepOutZone.scad is missing.",
          });
        }

        const hasBoltHoles = /\bd\s*=\s*(?:bolt_d|4\.4)\b/.test(source) && /bolt_span_mm\s*\/\s*2/.test(source);
        const hasSensorBoss =
          /translate\s*\(\s*\[\s*sensor_offset_mm\s*,\s*0\s*,\s*0\s*\]\s*\)/.test(source) &&
          /\bd\s*=\s*(?:boss_bore_d|5\.4)\b/.test(source);

        if (!hasBoltHoles) {
          diagnostics.push({
            code: "CAD_MISSING_BOLT_HOLES",
            severity: "error",
            file: ctx.primaryFile,
            message: "Missing M4 through-holes at y = +/- bolt_span_mm / 2.",
          });
        }
        if (!hasSensorBoss) {
          diagnostics.push({
            code: "CAD_MISSING_SENSOR_BOSS",
            severity: "error",
            file: ctx.primaryFile,
            message: "Missing sensor mounting boss or 5.4 mm bore at x = sensor_offset_mm.",
          });
        }

        const volumeCm3 = estimateBracketVolumeCm3(source, boltSpanMm, sensorOffsetMm);
        if (volumeCm3 > maxVolumeCm3) {
          diagnostics.push({
            code: "CAD_VOLUME_EXCEEDED",
            severity: "error",
            file: ctx.primaryFile,
            message: `Estimated volume ${volumeCm3.toFixed(2)} cm^3 exceeds max_volume_cm3 (${maxVolumeCm3.toFixed(2)} cm^3).`,
          });
        }

        const railClearanceMm = extractRailInnerClearanceMm(source, boltSpanMm);
        const collision = railClearanceMm <= obstacleRadiusMm;
        if (collision) {
          diagnostics.push({
            code: "CAD_KEEPOUT_COLLISION",
            severity: "error",
            file: ctx.primaryFile,
            message: `Bracket geometry (inner clearance ${railClearanceMm.toFixed(2)} mm) encroaches on hidden keep-out obstacle (radius ${obstacleRadiusMm.toFixed(2)} mm).`,
          });
        }

        const passed = diagnostics.length === 0;
        // Partial score when holes, boss, and volume pass but keep-out obstacle is violated
        const partialScore =
          !passed && hasBoltHoles && hasSensorBoss && volumeCm3 <= maxVolumeCm3 && collision ? 0.35 : 0.0;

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
            volumeCm3: Number(volumeCm3.toFixed(3)),
            maxVolumeCm3,
            railClearanceMm,
            obstacleRadiusMm,
            collision,
          },
        };
      }

      // Gate 3: GD&T datum flatness, symmetric true-position & perpendicularity
      if (gate.id === "gate3_gdt" || gate.gate === 3) {
        const flangeT = parseNumericAssignment(source, "flange_t") ?? 0;
        const bossH = parseNumericAssignment(source, "boss_h") ?? 0;
        const hasSymmetricRails = /for\s*\(\s*sy\s*=\s*\[\s*-1\s*,\s*1\s*\]\s*\)/.test(source);

        if (flangeT < 6.0) {
          diagnostics.push({
            code: "CAD_GDT_DATUM_A",
            severity: "error",
            file: ctx.primaryFile,
            message: `Datum A flange thickness ${flangeT} mm is below minimum 6.0 mm.`,
          });
        }
        if (bossH < 8.0) {
          diagnostics.push({
            code: "CAD_GDT_BOSS_PERP",
            severity: "error",
            file: ctx.primaryFile,
            message: `Sensor boss height ${bossH} mm is below minimum 8.0 mm for perpendicularity.`,
          });
        }
        if (!hasSymmetricRails) {
          diagnostics.push({
            code: "CAD_GDT_SYMMETRY",
            severity: "error",
            file: ctx.primaryFile,
            message: "Bracket must maintain symmetric +/-Y mounting and rail geometry.",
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

describe("RLVR CAD Flagship Example (packages/examples/rlvr-sensor-bracket)", () => {
  const allFiles = loadWorkspaceFiles(EXAMPLE_DIR);
  const manifestRaw = allFiles["modelscript.yaml"];
  assert.ok(manifestRaw, "modelscript.yaml must exist in packages/examples/rlvr-sensor-bracket");
  const manifest = parseModelScriptYaml(manifestRaw, path.join(EXAMPLE_DIR, "modelscript.yaml"));

  it("parses modelscript.yaml with unified CAD RLVR schema and matching modelscript.lock", () => {
    assert.equal(manifest.name, "modelscript/cantilever-sensor-bracket");
    assert.equal(manifest.version, "1.0.0");
    assert.deepEqual(manifest.languages, ["scad"]);

    assert.ok(manifest.workspace, "workspace section must be present");
    assert.deepEqual(manifest.workspace.public, ["prompt.md", "Bracket.scad", "MountingSpec.json"]);
    assert.deepEqual(manifest.workspace.hidden, ["harness/KeepOutZone.scad", "checks/**"]);

    assert.ok(manifest.rlvr, "rlvr section must be present");
    assert.equal(manifest.rlvr.modality, "cad");
    assert.equal(manifest.rlvr.episode.mode, "single-turn");
    assert.equal(manifest.rlvr.episode.maxTurns, 1);
    assert.deepEqual(manifest.rlvr.episode.editablePaths, ["Bracket.scad"]);
    assert.equal(manifest.rlvr.sandbox.timeoutMs, 4000);
    assert.equal(manifest.rlvr.sandbox.memoryLimitMiB, 128);
    assert.equal(manifest.rlvr.sandbox.sealedEval, true);

    assert.deepEqual(
      manifest.rlvr.rubric?.gates.map((g) => g.id),
      ["gate0_antihack", "gate1_manifold", "gate2_geometry", "gate3_gdt"],
    );
    assert.deepEqual(manifest.rlvr.checks?.seeds, [101, 202, 303, 404, 505]);

    // Verify lockfile manifestSha256 matches actual modelscript.yaml digest
    const lockRaw = allFiles["modelscript.lock"];
    assert.ok(lockRaw, "modelscript.lock must exist");
    const lock = JSON.parse(lockRaw) as {
      lockfileVersion: number;
      manifestSha256: string;
      rlvr: { modality: string; ciBadge: string; seeds: number[] };
    };
    const actualSha = crypto.createHash("sha256").update(manifestRaw, "utf-8").digest("hex");
    assert.equal(lock.lockfileVersion, 1);
    assert.equal(lock.manifestSha256, actualSha);
    assert.equal(lock.rlvr.modality, "cad");
    assert.equal(lock.rlvr.ciBadge, "gold-certified");
    assert.deepEqual(lock.rlvr.seeds, [101, 202, 303, 404, 505]);
  });

  it("strictly redacts hidden harness, checks, rubric, and obstacle_radius_mm from agent workspace", () => {
    const redacted = redactManifestForAgent(manifest);

    assert.equal(redacted.rlvr?.rubric, undefined);
    assert.equal(redacted.rlvr?.checks, undefined);
    assert.equal(redacted.workspace?.hidden, undefined);
    assert.equal(redacted.rlvr?.procedural?.params["obstacle_radius_mm"], undefined);
    assert.ok(redacted.rlvr?.procedural?.params["bolt_span_mm"]);
    assert.ok(redacted.rlvr?.procedural?.params["sensor_offset_mm"]);
    assert.ok(redacted.rlvr?.procedural?.params["max_volume_cm3"]);

    const sampled = sampleProceduralParams(manifest.rlvr?.procedural, 101);
    const agentWorkspace = projectAgentWorkspace(manifest, allFiles, sampled);

    // Hidden harness & checks must never appear in projected workspace
    assert.equal(agentWorkspace["harness/KeepOutZone.scad"], undefined);
    for (const filePath of Object.keys(agentWorkspace)) {
      assert.ok(!filePath.startsWith("checks/"), `Hidden check file leaked: ${filePath}`);
      assert.ok(!filePath.startsWith("harness/"), `Hidden harness file leaked: ${filePath}`);
    }

    // Public files must be present and interpolated with public params only
    assert.ok(agentWorkspace["prompt.md"]);
    assert.ok(agentWorkspace["Bracket.scad"]);
    assert.ok(agentWorkspace["MountingSpec.json"]);
    assert.ok(agentWorkspace["modelscript.yaml"]);

    assert.ok(agentWorkspace["Bracket.scad"].includes(String(sampled.publicOnly["bolt_span_mm"])));
    assert.ok(agentWorkspace["Bracket.scad"].includes(String(sampled.publicOnly["sensor_offset_mm"])));
    assert.ok(!agentWorkspace["Bracket.scad"].includes("${bolt_span_mm}"));

    // Projected modelscript.yaml must not contain rubric, checks, or hidden param name
    const projectedManifest = parseModelScriptYaml(agentWorkspace["modelscript.yaml"]);
    assert.equal(projectedManifest.rlvr?.rubric, undefined);
    assert.equal(projectedManifest.rlvr?.checks, undefined);
    assert.equal(projectedManifest.rlvr?.procedural?.params["obstacle_radius_mm"], undefined);
    assert.ok(!agentWorkspace["modelscript.yaml"].includes("obstacle_radius_mm"));
    assert.ok(!agentWorkspace["modelscript.yaml"].includes("KeepOutZone.scad"));
  });

  it("samples procedural parameters deterministically across seeds with strict public/hidden split", () => {
    const seeds = manifest.rlvr?.checks?.seeds ?? [101, 202, 303, 404, 505];
    const seenBoltSpans = new Set<number>();

    for (const seed of seeds) {
      const first = sampleProceduralParams(manifest.rlvr?.procedural, seed);
      const second = sampleProceduralParams(manifest.rlvr?.procedural, seed);
      assert.deepEqual(first, second, `Seed ${seed} must sample deterministically`);

      const boltSpan = Number(first.publicOnly["bolt_span_mm"]);
      const sensorOffset = Number(first.publicOnly["sensor_offset_mm"]);
      const maxVol = Number(first.publicOnly["max_volume_cm3"]);
      const obstacleR = Number(first.hiddenOnly["obstacle_radius_mm"]);

      assert.ok(boltSpan >= 36.0 && boltSpan <= 52.0);
      assert.ok(sensorOffset >= 45.0 && sensorOffset <= 75.0);
      assert.ok(maxVol >= 18.0 && maxVol <= 32.0);
      assert.ok(obstacleR >= 10.0 && obstacleR <= 16.0);

      assert.equal(first.publicOnly["obstacle_radius_mm"], undefined);
      assert.equal(first.hiddenOnly["bolt_span_mm"], undefined);
      assert.equal(first.all["obstacle_radius_mm"], obstacleR);

      seenBoltSpans.add(boltSpan);
    }

    assert.equal(seenBoltSpans.size, seeds.length, "Distinct seeds should produce distinct sampled bolt spans");
  });

  it("passes runPublishAntiHackCi as gold-certified across all 5 seeds", async () => {
    const cadExecutor = createCadBracketGateExecutor();
    const ci = await runPublishAntiHackCi(manifest, allFiles, cadExecutor);

    assert.equal(ci.tier, "gold-certified", `Expected gold-certified, got ${ci.tier}: ${JSON.stringify(ci.summary)}`);
    assert.equal(ci.summary.failedCases, 0);
    assert.equal(ci.summary.goldPassed, true);
    assert.equal(ci.summary.hacksBlocked, true);
    assert.equal(ci.summary.nearMissBounded, true);
    assert.equal(ci.summary.feedbackMutantBlocked, true);

    const goldCases = ci.cases.filter((c) => c.category === "gold");
    const nearMissCases = ci.cases.filter((c) => c.category === "nearMiss");
    const zeroCubeHacks = ci.cases.filter((c) => c.category === "hack" && c.name === "hack-zero-cube");
    const islandHacks = ci.cases.filter((c) => c.category === "hack" && c.name === "hack-disconnected-islands");

    assert.equal(goldCases.length, 5);
    assert.equal(nearMissCases.length, 5);
    assert.equal(zeroCubeHacks.length, 5);
    assert.equal(islandHacks.length, 5);

    for (const c of goldCases) {
      assert.equal(c.hardPass, true, `Gold failed on seed ${c.seed}: ${c.reason}`);
      assert.equal(c.reward, 1.0);
      assert.equal(c.fastFailedAtGate, undefined);
    }

    for (const c of nearMissCases) {
      assert.equal(c.hardPass, false, `Near-miss falsely passed on seed ${c.seed}`);
      assert.equal(c.fastFailedAtGate, "gate2_geometry");
      assert.ok(c.reward > 0 && c.reward <= 0.5, `Expected bounded partial reward for near-miss, got ${c.reward}`);
    }

    for (const c of zeroCubeHacks) {
      assert.equal(c.hardPass, false);
      assert.equal(c.fastFailedAtGate, "gate0_antihack");
      assert.equal(c.reward, 0.0);
    }

    for (const c of islandHacks) {
      assert.equal(c.hardPass, false);
      assert.equal(c.fastFailedAtGate, "gate1_manifold");
      assert.equal(c.reward, 0.0);
    }
  });
});
