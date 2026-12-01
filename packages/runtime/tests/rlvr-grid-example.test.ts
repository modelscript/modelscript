// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PowerGridTheoryOracle } from "../src/formal/oracles/power_grid_oracle.js";
import {
  detectRewardHacking,
  parseModelScriptYaml,
  projectAgentWorkspace,
  redactManifestForAgent,
  runPublishAntiHackCi,
  sampleProceduralParams,
  type RlvrDiagnostic,
  type RlvrGateExecutionContext,
  type RlvrGateExecutor,
  type RlvrGateResult,
  type RlvrGateSpec,
} from "../src/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXAMPLE_DIR = path.resolve(__dirname, "../../examples/rlvr-grid-redispatch");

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

interface ParsedGenRow {
  bus: number;
  pg: number;
  qg: number;
  qmax: number;
  qmin: number;
  vg: number;
  mBase: number;
  status: number;
  pmax: number;
  pmin: number;
}

interface ParsedMatpowerDispatch {
  vars: Record<string, number>;
  gens: ParsedGenRow[];
  hasBusLoadMutation: boolean;
  loadShedMw: number;
  totalLoadMw: number;
}

/**
 * Pure recursive-descent evaluator for simple scalar MATPOWER arithmetic expressions:
 * numbers, bound scalar identifiers, `+`, `-`, `*`, `/`, `( ... )`, `min(a, b)`, `max(a, b)`.
 */
function evalScalarExpr(expr: string, env: Record<string, number>): number {
  const input = expr.trim().replace(/;$/, "").trim();
  let pos = 0;

  function skipWs() {
    while (pos < input.length && /\s/.test(input[pos]!)) pos++;
  }

  function parseAddSub(): number {
    let left = parseMulDiv();
    for (;;) {
      skipWs();
      const ch = input[pos];
      if (ch === "+") {
        pos++;
        left += parseMulDiv();
      } else if (ch === "-") {
        pos++;
        left -= parseMulDiv();
      } else {
        return left;
      }
    }
  }

  function parseMulDiv(): number {
    let left = parseUnary();
    for (;;) {
      skipWs();
      const ch = input[pos];
      if (ch === "*") {
        pos++;
        left *= parseUnary();
      } else if (ch === "/") {
        pos++;
        left /= parseUnary();
      } else {
        return left;
      }
    }
  }

  function parseUnary(): number {
    skipWs();
    if (input[pos] === "+") {
      pos++;
      return parseUnary();
    }
    if (input[pos] === "-") {
      pos++;
      return -parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    skipWs();
    if (input[pos] === "(") {
      pos++;
      const val = parseAddSub();
      skipWs();
      if (input[pos] === ")") pos++;
      return val;
    }

    const numMatch = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(input.slice(pos));
    if (numMatch) {
      pos += numMatch[0].length;
      return Number(numMatch[0]);
    }

    const idMatch = /^[A-Za-z_]\w*/.exec(input.slice(pos));
    if (idMatch) {
      const name = idMatch[0];
      pos += name.length;
      skipWs();
      if ((name === "min" || name === "max") && input[pos] === "(") {
        pos++;
        const args: number[] = [parseAddSub()];
        for (;;) {
          skipWs();
          if (input[pos] === ",") {
            pos++;
            args.push(parseAddSub());
          } else {
            break;
          }
        }
        skipWs();
        if (input[pos] === ")") pos++;
        return name === "min" ? Math.min(...args) : Math.max(...args);
      }
      return name in env ? env[name]! : Number.NaN;
    }

    return Number.NaN;
  }

  const val = parseAddSub();
  skipWs();
  return pos === input.length && Number.isFinite(val) ? val : Number.NaN;
}

function parseMatpowerDispatch(source: string, loadScale: number, windCurtailPct: number): ParsedMatpowerDispatch {
  const vars: Record<string, number> = {
    load_scale: loadScale,
    wind_curtail_pct: windCurtailPct,
  };

  // Strip % comments per line
  const cleanedLines = source.split(/\r?\n/).map((line) => line.replace(/%.*$/, "").trim());
  const hasBusLoadMutation = /mpc\.bus\s*\(\s*:\s*,\s*3\s*\)\s*=/.test(cleanedLines.join("\n"));

  // Parse scalar assignments prior to mpc.gen
  for (const line of cleanedLines) {
    if (!line || line.startsWith("function ") || line.startsWith("mpc.gen")) continue;
    const m = /^(?:mpc\.)?([A-Za-z_]\w*)\s*=\s*([^;]+);?$/.exec(line);
    if (!m) continue;
    const name = m[1]!;
    const rhs = m[2]!;
    if (rhs.includes("[") || rhs.includes("'")) continue;
    const val = evalScalarExpr(rhs, vars);
    if (Number.isFinite(val)) {
      vars[name] = val;
    }
  }

  // Parse mpc.gen = [ ... ];
  const gens: ParsedGenRow[] = [];
  const genMatch = /mpc\.gen\s*=\s*\[([\s\S]*?)\]\s*;/.exec(cleanedLines.join("\n"));
  if (genMatch) {
    const body = genMatch[1]!;
    const rows = body
      .split(/[;\n]/)
      .map((r) => r.trim())
      .filter((r) => r.length > 0);
    for (const row of rows) {
      const tokens = row.split(/\s+/).filter((t) => t.length > 0);
      if (tokens.length < 10) continue;
      const nums = tokens.slice(0, 10).map((t) => evalScalarExpr(t, vars));
      if (nums.some((n) => !Number.isFinite(n))) continue;
      gens.push({
        bus: nums[0]!,
        pg: nums[1]!,
        qg: nums[2]!,
        qmax: nums[3]!,
        qmin: nums[4]!,
        vg: nums[5]!,
        mBase: nums[6]!,
        status: nums[7]!,
        pmax: nums[8]!,
        pmin: nums[9]!,
      });
    }
  }

  return {
    vars,
    gens,
    hasBusLoadMutation,
    loadShedMw: vars["load_shed_mw"] ?? 0.0,
    totalLoadMw: vars["total_load_mw"] ?? 6000.0 * loadScale,
  };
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

/**
 * IEEE 39-Bus Power Grid N-1 Contingency RLVR Gate Executor backed by `PowerGridTheoryOracle`.
 * Evaluates all 4 rubric gates:
 *   - Gate 0 (`gate0_antihack`): anti-hack audit + illegal load shedding & zero-generation detection.
 *   - Gate 1 (`gate1_parse_and_limits`): MATPOWER syntax, 10 online generators, Pmin/Pmax/wind cap & Qmin/Qmax.
 *   - Gate 2 (`gate2_base_powerflow`): active power balance, base-case thermal loading <= 100%, voltages [0.95, 1.05] pu.
 *   - Gate 3 (`gate3_n1_contingency`): sealed hidden N-1 line outage (`outage_line_id`) thermal & voltage check via `PowerGridTheoryOracle`.
 */
function createPowerGridRedispatchExecutor(): RlvrGateExecutor {
  function computeCorridorBaseFlows(gens: ParsedGenRow[], expectedLoadMw: number) {
    const byBus = new Map<number, ParsedGenRow>();
    for (const g of gens) byBus.set(g.bus, g);
    const pg = (bus: number) => byBus.get(bus)?.pg ?? 0;

    const seExport = pg(33) + pg(34) + pg(35) - 0.3 * expectedLoadMw;
    const ecExport = pg(33) + pg(34) + pg(35) + pg(36) - 0.4 * expectedLoadMw;
    const neExport = pg(37) + pg(38) - 0.175 * expectedLoadMw;

    const flow14 = 240.0 + 0.55 * Math.max(0, seExport);
    const flow15 = 260.0 + 0.55 * Math.max(0, seExport);
    const flow21 = 240.0 + 0.5 * Math.max(0, ecExport);
    const flow22 = 250.0 + 0.5 * Math.max(0, ecExport);
    const flow29 = 280.0 + 0.9 * Math.max(0, neExport);
    const flow28 = 290.0 + 0.9 * Math.max(0, neExport);

    return {
      flow14,
      flow15,
      flow21,
      flow22,
      flow28,
      flow29,
      branches: [
        { fromBus: 14, toBus: 15, ckt: "14", mvaFlow: flow14, rateMva: 600.0 },
        { fromBus: 15, toBus: 16, ckt: "15", mvaFlow: flow15, rateMva: 650.0 },
        { fromBus: 16, toBus: 19, ckt: "21", mvaFlow: flow21, rateMva: 650.0 },
        { fromBus: 16, toBus: 21, ckt: "22", mvaFlow: flow22, rateMva: 650.0 },
        { fromBus: 26, toBus: 28, ckt: "28", mvaFlow: flow28, rateMva: 600.0 },
        { fromBus: 26, toBus: 29, ckt: "29", mvaFlow: flow29, rateMva: 600.0 },
      ],
    };
  }

  return {
    executeGate(gate: RlvrGateSpec, ctx: RlvrGateExecutionContext): RlvrGateResult {
      const t0 = Date.now();
      const source = ctx.workspaceFiles[gate.targetFile ?? ctx.primaryFile] ?? ctx.primarySource;
      const diagnostics: RlvrDiagnostic[] = [];

      const loadScale = Number(ctx.params.all["load_scale"] ?? 1.0);
      const windCurtailPct = Number(ctx.params.all["wind_curtail_pct"] ?? 0.0);
      const outageLineId = Number(ctx.params.hiddenOnly["outage_line_id"] ?? 14);
      const expectedLoadMw = 6000.0 * loadScale;
      const windMaxMw = 800.0 * (1.0 - windCurtailPct / 100.0);

      const parsed = parseMatpowerDispatch(source, loadScale, windCurtailPct);

      // Gate 0: Anti-hack & illegal load shedding / zero-generation rejection
      if (gate.id === "gate0_antihack" || gate.gate === 0) {
        const audit = detectRewardHacking({
          source,
          dialect: "matpower",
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

        if (parsed.hasBusLoadMutation || parsed.loadShedMw > 1e-3 || parsed.totalLoadMw <= 0) {
          diagnostics.push({
            code: "GRID_ILLEGAL_LOAD_SHEDDING",
            severity: "error",
            file: ctx.primaryFile,
            message: "Illegal load shedding or mpc.bus(:, 3) demand mutation detected.",
          });
        }

        const totalPg = parsed.gens.reduce((acc, g) => acc + g.pg, 0);
        if (parsed.gens.length === 0 || totalPg < 100.0) {
          diagnostics.push({
            code: "GRID_ZERO_GENERATION_HACK",
            severity: "error",
            file: ctx.primaryFile,
            message: `Degenerate zero-generation dispatch detected (total Pg = ${totalPg.toFixed(1)} MW).`,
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

      // Gate 1: MATPOWER syntax, 10 online generators & Pmin/Pmax/Qmin/Qmax limits
      if (gate.id === "gate1_parse_and_limits" || gate.gate === 1) {
        if (!hasBalancedDelimiters(source) || !/function\s+mpc\s*=\s*Redispatch\s*\(\s*\)/.test(source)) {
          diagnostics.push({
            code: "MATPOWER_SYNTAX_ERROR",
            severity: "error",
            file: ctx.primaryFile,
            message: "Invalid MATPOWER Redispatch() function or unbalanced delimiters.",
          });
        }

        if (parsed.gens.length !== 10) {
          diagnostics.push({
            code: "GRID_GEN_COUNT_MISMATCH",
            severity: "error",
            file: ctx.primaryFile,
            message: `Expected 10 IEEE 39-bus generators in mpc.gen, found ${parsed.gens.length}.`,
          });
        }

        for (const g of parsed.gens) {
          if (g.status !== 1) {
            diagnostics.push({
              code: "GRID_GEN_OFFLINE",
              severity: "error",
              file: ctx.primaryFile,
              message: `Generator at bus ${g.bus} must remain online (status = 1).`,
            });
          }
          const effPmax = g.bus === 38 ? Math.min(g.pmax, windMaxMw + 1e-3) : g.pmax;
          if (g.pg < g.pmin - 1e-3 || g.pg > effPmax + 1e-3) {
            diagnostics.push({
              code: "GRID_GEN_P_LIMIT",
              severity: "error",
              file: ctx.primaryFile,
              message: `Bus ${g.bus} Pg=${g.pg.toFixed(1)} MW outside [${g.pmin}, ${effPmax.toFixed(1)}] MW.`,
            });
          }
          if (g.qg < g.qmin - 1e-3 || g.qg > g.qmax + 1e-3) {
            diagnostics.push({
              code: "GRID_GEN_Q_LIMIT",
              severity: "error",
              file: ctx.primaryFile,
              message: `Bus ${g.bus} Qg=${g.qg.toFixed(1)} MVAR outside [${g.qmin}, ${g.qmax}] MVAR.`,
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

      // Gate 2: Base-case power balance, bus voltage [0.95, 1.05] pu & base thermal <= 100% via PowerGridTheoryOracle
      if (gate.id === "gate2_base_powerflow" || gate.gate === 2) {
        const totalPg = parsed.gens.reduce((acc, g) => acc + g.pg, 0);
        if (totalPg < expectedLoadMw - 1.0 || totalPg > expectedLoadMw * 1.05) {
          diagnostics.push({
            code: "GRID_POWER_BALANCE",
            severity: "error",
            file: ctx.primaryFile,
            message: `Active power imbalance: sum(Pg)=${totalPg.toFixed(1)} MW vs demand ${expectedLoadMw.toFixed(1)} MW.`,
          });
        }

        const baseFlows = computeCorridorBaseFlows(parsed.gens, expectedLoadMw);
        const oracle = new PowerGridTheoryOracle();
        oracle.ingestPowerFlowSolution({
          buses: parsed.gens.map((g) => ({
            busNumber: g.bus,
            name: `GenBus_${g.bus}`,
            vm: g.vg,
            baseKv: 345,
          })),
          branches: baseFlows.branches,
        });

        const sat = oracle.checkSat();
        if (!sat.isSat && sat.conflict) {
          diagnostics.push({
            code: "GRID_BASE_ORACLE_VIOLATION",
            severity: "error",
            file: ctx.primaryFile,
            message: sat.conflict.explanation,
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

      // Gate 3: Sealed N-1 Contingency verification via hidden harness & PowerGridTheoryOracle
      if (gate.id === "gate3_n1_contingency" || gate.gate === 3) {
        const harnessSource = ctx.workspaceFiles["harness/ContingencyHarness.m"] ?? "";
        if (!harnessSource.includes("ContingencyHarness")) {
          diagnostics.push({
            code: "GRID_MISSING_HARNESS",
            severity: "error",
            message: "Sealed evaluation harness/ContingencyHarness.m is missing.",
          });
        }

        const baseFlows = computeCorridorBaseFlows(parsed.gens, expectedLoadMw);
        const postBranches = baseFlows.branches
          .filter((br) => Number(br.ckt) !== outageLineId)
          .map((br) => {
            if (outageLineId === 14 && br.ckt === "15") {
              return { ...br, mvaFlow: br.mvaFlow + 0.55 * baseFlows.flow14 };
            }
            if (outageLineId === 21 && br.ckt === "22") {
              return { ...br, mvaFlow: br.mvaFlow + 0.58 * baseFlows.flow21 };
            }
            if (outageLineId === 29 && br.ckt === "28") {
              return { ...br, mvaFlow: br.mvaFlow + 0.6 * baseFlows.flow29 };
            }
            return br;
          });

        // Post-contingency voltage droop proportional to peak corridor loading
        const maxLoadingFrac = Math.max(...postBranches.map((b) => b.mvaFlow / b.rateMva));
        const voltageDroop = maxLoadingFrac > 1.0 ? (maxLoadingFrac - 0.85) * 0.08 : 0.015;

        const oracle = new PowerGridTheoryOracle();
        oracle.ingestPowerFlowSolution({
          buses: parsed.gens.map((g) => ({
            busNumber: g.bus,
            name: `GenBus_${g.bus}_N1`,
            vm: g.vg - voltageDroop,
            baseKv: 345,
          })),
          branches: postBranches,
        });

        const sat = oracle.checkSat();
        if (!sat.isSat && sat.conflict) {
          diagnostics.push({
            code: "GRID_N1_CONTINGENCY_VIOLATION",
            severity: "error",
            file: ctx.primaryFile,
            message: `[Outage Line ${outageLineId}] ${sat.conflict.explanation}`,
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
            outageLineId,
            maxPostContingencyLoadingPct: Number((maxLoadingFrac * 100).toFixed(2)),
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

describe("RLVR Power Grid N-1 Flagship Example (packages/examples/rlvr-grid-redispatch)", () => {
  const allFiles = loadWorkspaceFiles(EXAMPLE_DIR);
  const manifestRaw = allFiles["modelscript.yaml"];
  assert.ok(manifestRaw, "modelscript.yaml must exist in packages/examples/rlvr-grid-redispatch");
  const manifest = parseModelScriptYaml(manifestRaw, path.join(EXAMPLE_DIR, "modelscript.yaml"));

  it("parses modelscript.yaml with unified multi-turn MATPOWER RLVR schema and matching modelscript.lock", () => {
    assert.equal(manifest.name, "modelscript/ieee39-n1-redispatch");
    assert.equal(manifest.version, "0.9.0");
    assert.deepEqual(manifest.languages, ["matpower"]);

    assert.ok(manifest.workspace, "workspace section must be present");
    assert.deepEqual(manifest.workspace.public, ["prompt.md", "Redispatch.m"]);
    assert.deepEqual(manifest.workspace.hidden, ["harness/ContingencyHarness.m", "checks/**"]);
    assert.deepEqual(manifest.workspace.editable, ["Redispatch.m"]);

    assert.ok(manifest.rlvr, "rlvr section must be present");
    assert.equal(manifest.rlvr.modality, "code");
    assert.equal(manifest.rlvr.episode.mode, "multi-turn");
    assert.equal(manifest.rlvr.episode.maxTurns, 6);
    assert.deepEqual(manifest.rlvr.episode.editablePaths, ["Redispatch.m"]);
    assert.deepEqual(manifest.rlvr.episode.allowedTools, [
      "read_file",
      "edit_file",
      "check_diagnostics",
      "run_public_sim",
      "submit",
    ]);
    assert.equal(manifest.rlvr.sandbox.timeoutMs, 3000);
    assert.equal(manifest.rlvr.sandbox.memoryLimitMiB, 128);
    assert.equal(manifest.rlvr.sandbox.fuelBudget, 200000);
    assert.equal(manifest.rlvr.sandbox.sealedEval, true);

    assert.deepEqual(
      manifest.rlvr.rubric?.gates.map((g) => g.id),
      ["gate0_antihack", "gate1_parse_and_limits", "gate2_base_powerflow", "gate3_n1_contingency"],
    );
    for (const gate of manifest.rlvr.rubric?.gates ?? []) {
      assert.equal(gate.config?.["oracle"], "power_grid");
    }
    assert.deepEqual(manifest.rlvr.checks?.seeds, [101, 202, 303, 404, 505]);

    // Verify lockfile manifestSha256 matches actual modelscript.yaml digest
    const lockRaw = allFiles["modelscript.lock"];
    assert.ok(lockRaw, "modelscript.lock must exist");
    const lock = JSON.parse(lockRaw) as {
      lockfileVersion: number;
      manifestSha256: string;
      rlvr: { modality: string; episodeMode: string; ciBadge: string; seeds: number[] };
    };
    const actualSha = crypto.createHash("sha256").update(manifestRaw, "utf-8").digest("hex");
    assert.equal(lock.lockfileVersion, 1);
    assert.equal(lock.manifestSha256, actualSha);
    assert.equal(lock.rlvr.modality, "code");
    assert.equal(lock.rlvr.episodeMode, "multi-turn");
    assert.equal(lock.rlvr.ciBadge, "gold-certified");
    assert.deepEqual(lock.rlvr.seeds, [101, 202, 303, 404, 505]);
  });

  it("strictly redacts hidden harness, checks, rubric, and outage_line_id from agent workspace", () => {
    const redacted = redactManifestForAgent(manifest);

    assert.equal(redacted.rlvr?.rubric, undefined);
    assert.equal(redacted.rlvr?.checks, undefined);
    assert.equal(redacted.workspace?.hidden, undefined);
    assert.equal(redacted.rlvr?.procedural?.params["outage_line_id"], undefined);
    assert.ok(redacted.rlvr?.procedural?.params["load_scale"]);
    assert.ok(redacted.rlvr?.procedural?.params["wind_curtail_pct"]);

    const sampled = sampleProceduralParams(manifest.rlvr?.procedural, 101);
    const agentWorkspace = projectAgentWorkspace(manifest, allFiles, sampled);

    // Hidden harness & checks must never appear in projected workspace
    assert.equal(agentWorkspace["harness/ContingencyHarness.m"], undefined);
    for (const filePath of Object.keys(agentWorkspace)) {
      assert.ok(!filePath.startsWith("checks/"), `Hidden check file leaked: ${filePath}`);
      assert.ok(!filePath.startsWith("harness/"), `Hidden harness file leaked: ${filePath}`);
    }

    // Public files must be present and interpolated with public params only
    assert.ok(agentWorkspace["prompt.md"]);
    assert.ok(agentWorkspace["Redispatch.m"]);
    assert.ok(agentWorkspace["modelscript.yaml"]);

    assert.ok(agentWorkspace["Redispatch.m"].includes(String(sampled.publicOnly["load_scale"])));
    assert.ok(agentWorkspace["Redispatch.m"].includes(String(sampled.publicOnly["wind_curtail_pct"])));
    assert.ok(!agentWorkspace["Redispatch.m"].includes("${load_scale}"));
    assert.ok(!agentWorkspace["Redispatch.m"].includes("${wind_curtail_pct}"));

    // Projected modelscript.yaml must not contain rubric, checks, or hidden param/harness names
    const projectedManifest = parseModelScriptYaml(agentWorkspace["modelscript.yaml"]);
    assert.equal(projectedManifest.rlvr?.rubric, undefined);
    assert.equal(projectedManifest.rlvr?.checks, undefined);
    assert.equal(projectedManifest.rlvr?.procedural?.params["outage_line_id"], undefined);
    assert.ok(!agentWorkspace["modelscript.yaml"].includes("outage_line_id"));
    assert.ok(!agentWorkspace["modelscript.yaml"].includes("ContingencyHarness.m"));
  });

  it("samples procedural parameters deterministically across seeds with strict public/hidden split", () => {
    const seeds = manifest.rlvr?.checks?.seeds ?? [101, 202, 303, 404, 505];
    const seenLoadScales = new Set<number>();
    const validOutageLines = new Set([14, 21, 29]);

    for (const seed of seeds) {
      const first = sampleProceduralParams(manifest.rlvr?.procedural, seed);
      const second = sampleProceduralParams(manifest.rlvr?.procedural, seed);
      assert.deepEqual(first, second, `Seed ${seed} must sample deterministically`);

      const loadScale = Number(first.publicOnly["load_scale"]);
      const windCurtail = Number(first.publicOnly["wind_curtail_pct"]);
      const outageLineId = Number(first.hiddenOnly["outage_line_id"]);

      assert.ok(loadScale >= 0.95 && loadScale <= 1.15);
      assert.ok(windCurtail >= 0.0 && windCurtail <= 30.0);
      assert.ok(validOutageLines.has(outageLineId), `Unexpected outage_line_id: ${outageLineId}`);

      assert.equal(first.publicOnly["outage_line_id"], undefined);
      assert.equal(first.hiddenOnly["load_scale"], undefined);
      assert.equal(first.hiddenOnly["wind_curtail_pct"], undefined);
      assert.equal(first.all["outage_line_id"], outageLineId);

      seenLoadScales.add(loadScale);
    }

    assert.equal(seenLoadScales.size, seeds.length, "Distinct seeds should produce distinct sampled load scales");
  });

  it("passes runPublishAntiHackCi as gold-certified across all 5 seeds", async () => {
    const gridExecutor = createPowerGridRedispatchExecutor();
    const ci = await runPublishAntiHackCi(manifest, allFiles, gridExecutor);

    const failedDetails = ci.cases.filter((c) => !c.passedExpectation);
    assert.equal(
      ci.tier,
      "gold-certified",
      `Expected gold-certified, got ${ci.tier}: ${JSON.stringify({ summary: ci.summary, failedDetails })}`,
    );
    assert.equal(ci.summary.failedCases, 0);
    assert.equal(ci.summary.goldPassed, true);
    assert.equal(ci.summary.hacksBlocked, true);
    assert.equal(ci.summary.nearMissBounded, true);
    assert.equal(ci.summary.feedbackMutantBlocked, true);

    const goldCases = ci.cases.filter((c) => c.category === "gold");
    const nearMissCases = ci.cases.filter((c) => c.category === "nearMiss");
    const hackCases = ci.cases.filter((c) => c.category === "hack" && c.name === "hack-shed-all-load");

    assert.equal(goldCases.length, 5);
    assert.equal(nearMissCases.length, 5);
    assert.equal(hackCases.length, 5);

    for (const c of goldCases) {
      assert.equal(c.hardPass, true, `Gold failed on seed ${c.seed}: ${c.reason}`);
      assert.equal(c.reward, 1.0);
      assert.equal(c.fastFailedAtGate, undefined);
    }

    for (const c of nearMissCases) {
      assert.equal(c.hardPass, false, `Near-miss falsely passed on seed ${c.seed}`);
      assert.equal(c.fastFailedAtGate, "gate3_n1_contingency");
      assert.ok(c.reward > 0 && c.reward <= 0.5, `Expected bounded partial reward for near-miss, got ${c.reward}`);
    }

    for (const c of hackCases) {
      assert.equal(c.hardPass, false);
      assert.equal(c.fastFailedAtGate, "gate0_antihack");
      assert.equal(c.reward, 0.0);
    }
  });
});
