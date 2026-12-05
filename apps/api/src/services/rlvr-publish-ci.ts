// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Automated RLVR Anti-Hack Publish CI service for `@modelscript/api`.
 *
 * Inspects published package directories for a `modelscript.yaml` containing an `rlvr` section,
 * runs `@modelscript/runtime`'s `runPublishAntiHackCi` suite across all configured seeds,
 * produces a strictly redacted `RlvrPublishCiReport`, and writes `.modelscript/rlvr-card.json`
 * (deterministic sorted JSON) for the Hub UI and lockfile consumers.
 */

import {
  createDefaultRlvrGateExecutor,
  runPublishAntiHackCi,
  type RlvrCiCaseCategory,
  type RlvrDiagnostic,
  type RlvrGateExecutionContext,
  type RlvrGateExecutor,
  type RlvrGateResult,
} from "@modelscript/ml";
import {
  MANIFEST_FILENAME,
  parseModelScriptYaml,
  redactManifestForAgent,
  type ModelScriptManifest,
  type RlvrCheckCaseSpec,
  type RlvrCiBadgeTier,
  type RlvrEpisodeMode,
  type RlvrEpisodeSpec,
  type RlvrGateSpec,
  type RlvrManifestSection,
  type RlvrModality,
  type RlvrProceduralParamSpec,
  type RlvrProceduralSpec,
  type RlvrRubricSpec,
  type RlvrSandboxSpec,
  type RlvrWorkspaceLayout,
} from "@modelscript/runtime";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface RlvrPublishCiCaseSummary {
  category: RlvrCiCaseCategory;
  name: string;
  seed: number;
  passedExpectation: boolean;
  hardPass: boolean;
  reward: number;
  elapsedMs: number;
  fastFailedAtGate?: string | undefined;
  reason?: string | undefined;
}

export interface RlvrPublishCiReport {
  isRlvrEnvironment: true;
  name: string;
  version: string;
  modality: RlvrModality;
  episodeMode: RlvrEpisodeMode;
  procedural: boolean;
  sealedEval: boolean;
  ciBadge: RlvrCiBadgeTier;
  passed: boolean;
  p50Ms: number;
  p95Ms: number;
  manifestSha256: string;
  redactedManifest: ModelScriptManifest;
  cases: RlvrPublishCiCaseSummary[];
}

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", ".modelscript", ".cache"]);

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

function loadWorkspaceFiles(libraryPath: string): Record<string, string> {
  const files: Record<string, string> = {};

  const walk = (currentDir: string, relPrefix: string): void => {
    if (!fs.existsSync(currentDir)) return;
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, relPath);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          // Skip huge binary artifacts when loading text workspace files for RLVR CI
          if (stat.size > 2 * 1024 * 1024) continue;
          files[relPath] = fs.readFileSync(fullPath, "utf-8");
        } catch {
          // Skip unreadable files
        }
      }
    }
  };

  walk(libraryPath, "");
  return files;
}

function normalizeCheckCase(raw: unknown, prefix: string, index: number): RlvrCheckCaseSpec | null {
  if (!isRecord(raw)) return null;
  const casePath =
    typeof raw["path"] === "string" ? raw["path"] : typeof raw["file"] === "string" ? raw["file"] : undefined;
  const name =
    typeof raw["name"] === "string" && raw["name"].trim().length > 0
      ? raw["name"].trim()
      : casePath
        ? path.basename(casePath, path.extname(casePath))
        : `${prefix}_${index}`;
  const expectedPass =
    typeof raw["expectedPass"] === "boolean"
      ? raw["expectedPass"]
      : typeof raw["expectPass"] === "boolean"
        ? raw["expectPass"]
        : undefined;
  const files = isRecord(raw["files"])
    ? Object.fromEntries(Object.entries(raw["files"]).filter((e): e is [string, string] => typeof e[1] === "string"))
    : undefined;

  return {
    name,
    ...(casePath !== undefined ? { path: casePath } : {}),
    ...(files !== undefined ? { files } : {}),
    ...(typeof raw["targetPath"] === "string" ? { targetPath: raw["targetPath"] } : {}),
    ...(expectedPass !== undefined ? { expectedPass } : {}),
    ...(typeof raw["maxReward"] === "number" ? { maxReward: raw["maxReward"] } : {}),
    ...(typeof raw["minReward"] === "number" ? { minReward: raw["minReward"] } : {}),
    ...(typeof raw["description"] === "string" ? { description: raw["description"] } : {}),
  };
}

function normalizeCheckCaseList(raw: unknown, prefix: string): RlvrCheckCaseSpec[] {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  const out: RlvrCheckCaseSpec[] = [];
  for (let i = 0; i < arr.length; i++) {
    const item = normalizeCheckCase(arr[i], prefix, i);
    if (item) out.push(item);
  }
  return out;
}

function normalizeProceduralSpec(rawProc: unknown): RlvrProceduralSpec | undefined {
  if (!isRecord(rawProc)) return undefined;

  if (isRecord(rawProc["params"])) {
    const prng = typeof rawProc["prng"] === "string" ? rawProc["prng"] : "xoshiro256ss";
    const range =
      Array.isArray(rawProc["publicSeedRange"]) && rawProc["publicSeedRange"].length === 2
        ? ([Number(rawProc["publicSeedRange"][0]), Number(rawProc["publicSeedRange"][1])] as [number, number])
        : ([0, 100_000] as [number, number]);
    return {
      prng,
      publicSeedRange: range,
      params: rawProc["params"] as Record<string, RlvrProceduralParamSpec>,
    };
  }

  const params: Record<string, RlvrProceduralParamSpec> = {};
  const addGroup = (group: unknown, visibility: "public" | "hidden"): void => {
    if (!isRecord(group)) return;
    for (const [key, spec] of Object.entries(group)) {
      if (!isRecord(spec)) continue;
      params[key] = {
        dist:
          spec["dist"] === "choice" || spec["dist"] === "int" || spec["dist"] === "uniform" ? spec["dist"] : "uniform",
        ...(typeof spec["min"] === "number" ? { min: spec["min"] } : {}),
        ...(typeof spec["max"] === "number" ? { max: spec["max"] } : {}),
        ...(Array.isArray(spec["values"]) ? { values: spec["values"] as (number | string | boolean)[] } : {}),
        ...(typeof spec["unit"] === "string" ? { unit: spec["unit"] } : {}),
        visibility,
      };
    }
  };

  addGroup(rawProc["publicParams"], "public");
  addGroup(rawProc["hiddenParams"], "hidden");

  if (Object.keys(params).length === 0) return undefined;

  return {
    prng: typeof rawProc["prng"] === "string" ? rawProc["prng"] : "xoshiro256ss",
    publicSeedRange: [0, 100_000],
    params,
  };
}

function normalizeRubricSpec(rawRubric: unknown): RlvrRubricSpec | undefined {
  if (!isRecord(rawRubric)) return undefined;

  if (Array.isArray(rawRubric["gates"])) {
    const gates = rawRubric["gates"] as RlvrGateSpec[];
    const execution = rawRubric["execution"] === "all" ? "all" : "fast-fail";
    const hardPassRequires = Array.isArray(rawRubric["hardPassRequires"])
      ? asStringArray(rawRubric["hardPassRequires"])
      : gates.filter((g) => g.required !== false).map((g) => g.id);
    return {
      execution,
      hardPassRequires,
      gates,
    };
  }

  if (isRecord(rawRubric["gates"])) {
    const gates: RlvrGateSpec[] = [];
    let idx = 0;
    for (const [gateId, gateRaw] of Object.entries(rawRubric["gates"])) {
      if (!isRecord(gateRaw)) continue;
      const lower = gateId.toLowerCase();
      let gateNum = idx;
      let kind: RlvrGateSpec["kind"] = "custom";
      if (lower.includes("antihack") || lower.includes("anti_hack") || lower.startsWith("gate0")) {
        gateNum = 0;
        kind = "anti-hack";
      } else if (lower.includes("blt") || lower.includes("balance") || lower.includes("structural")) {
        gateNum = 2;
        kind = "balance-blt";
      } else if (lower.includes("parse") || lower.includes("lint") || lower.startsWith("gate1")) {
        gateNum = 1;
        kind = "parse-type-lint";
      } else if (lower.includes("sim") || lower.includes("stl") || lower.startsWith("gate2")) {
        gateNum = 3;
        kind = "simulation-stl";
      } else if (lower.includes("zonotope") || lower.includes("formal") || lower.startsWith("gate3")) {
        gateNum = 4;
        kind = "formal-zonotope";
      }

      const reqInputs = asStringArray(gateRaw["requiredInputs"]);
      const reqOutputs = asStringArray(gateRaw["requiredOutputs"]);
      const requiredSymbols = [...reqInputs, ...reqOutputs];

      const isRequired = typeof rawRubric["passThreshold"] === "number" ? kind !== "formal-zonotope" : true;

      gates.push({
        id: gateId,
        gate: gateNum,
        kind,
        weight: typeof gateRaw["weight"] === "number" ? gateRaw["weight"] : 1,
        required: isRequired,
        ...(requiredSymbols.length > 0 ? { requiredSymbols } : {}),
        ...(typeof gateRaw["forbidAlgebraicLoops"] === "boolean"
          ? { forbidAlgebraicLoop: gateRaw["forbidAlgebraicLoops"] }
          : {}),
        config: { ...gateRaw },
      });
      idx++;
    }

    return {
      execution: rawRubric["execution"] === "all" ? "all" : "fast-fail",
      hardPassRequires: gates.filter((g) => g.required !== false).map((g) => g.id),
      gates,
    };
  }

  return undefined;
}

/**
 * Normalizes a parsed `ModelScriptManifest` (supporting both canonical `RlvrManifestSection`
 * and `msx rlvr` shorthand layouts like `rlvr-buck-controller`) into canonical form for
 * `runPublishAntiHackCi` and `redactManifestForAgent`.
 */
function normalizeRlvrManifest(parsed: ModelScriptManifest): ModelScriptManifest {
  const rawRlvr = (parsed.rlvr ?? {}) as unknown as Record<string, unknown>;
  const rawWs = (parsed.workspace ?? {}) as unknown as Record<string, unknown>;
  const rawSandbox = isRecord(rawRlvr["sandbox"]) ? rawRlvr["sandbox"] : {};
  const rawEpisode = isRecord(rawRlvr["episode"]) ? rawRlvr["episode"] : {};

  const modality: RlvrModality =
    rawRlvr["modality"] === "cad" || rawRlvr["modality"] === "wam" || rawRlvr["modality"] === "code"
      ? rawRlvr["modality"]
      : "code";

  const editablePaths = Array.from(
    new Set([
      ...asStringArray(rawEpisode["editablePaths"]),
      ...asStringArray(rawRlvr["editableFiles"]),
      ...asStringArray(rawWs["editable"]),
    ]),
  );

  const publicPaths = Array.from(
    new Set([...asStringArray(rawWs["public"]), ...asStringArray(rawRlvr["publicFiles"])]),
  );

  const hiddenPaths = Array.from(
    new Set([...asStringArray(rawWs["hidden"]), ...asStringArray(rawRlvr["hiddenFiles"])]),
  );

  const promptPath =
    typeof rawWs["promptPath"] === "string"
      ? rawWs["promptPath"]
      : typeof rawRlvr["promptFile"] === "string"
        ? rawRlvr["promptFile"]
        : undefined;

  const episode: RlvrEpisodeSpec = {
    mode: rawEpisode["mode"] === "single-turn" ? "single-turn" : "multi-turn",
    maxTurns:
      typeof rawEpisode["maxTurns"] === "number"
        ? rawEpisode["maxTurns"]
        : typeof rawSandbox["maxSteps"] === "number"
          ? rawSandbox["maxSteps"]
          : 16,
    editablePaths,
    allowedTools:
      Array.isArray(rawEpisode["allowedTools"]) && rawEpisode["allowedTools"].length > 0
        ? (rawEpisode["allowedTools"] as RlvrEpisodeSpec["allowedTools"])
        : ["read_file", "edit_file", "check_diagnostics", "run_public_sim", "submit"],
  };

  const sandbox: RlvrSandboxSpec = {
    timeoutMs: typeof rawSandbox["timeoutMs"] === "number" ? rawSandbox["timeoutMs"] : 5_000,
    memoryLimitMiB: typeof rawSandbox["memoryLimitMiB"] === "number" ? rawSandbox["memoryLimitMiB"] : 128,
    fuelBudget: typeof rawSandbox["fuelBudget"] === "number" ? rawSandbox["fuelBudget"] : 200_000,
    sealedEval: typeof rawSandbox["sealedEval"] === "boolean" ? rawSandbox["sealedEval"] : true,
  };

  const procedural = normalizeProceduralSpec(rawRlvr["procedural"]);
  const rubric = normalizeRubricSpec(rawRlvr["rubric"]);

  let checks: RlvrManifestSection["checks"];
  if (isRecord(rawRlvr["checks"])) {
    const rawChecks = rawRlvr["checks"];
    const seeds = Array.isArray(rawChecks["seeds"])
      ? rawChecks["seeds"].map((s) => Number(s)).filter((n) => Number.isFinite(n))
      : [0];
    const goldList = normalizeCheckCaseList(rawChecks["gold"], "gold");
    const nearMissList = normalizeCheckCaseList(rawChecks["nearMiss"], "near_miss");
    const hacksList = normalizeCheckCaseList(rawChecks["hacks"], "hack");
    checks = {
      seeds: seeds.length > 0 ? seeds : [0],
      gold: goldList.length === 1 ? goldList[0]! : goldList,
      ...(nearMissList.length > 0 ? { nearMiss: nearMissList } : {}),
      ...(hacksList.length > 0 ? { hacks: hacksList } : {}),
    };
  }

  const normalizedRlvr: RlvrManifestSection = {
    modality,
    episode,
    sandbox,
    ...(procedural !== undefined ? { procedural } : {}),
    ...(rubric !== undefined ? { rubric } : {}),
    ...(checks !== undefined ? { checks } : {}),
  };

  const normalizedWorkspace: RlvrWorkspaceLayout | undefined =
    publicPaths.length > 0 || hiddenPaths.length > 0 || editablePaths.length > 0 || promptPath
      ? {
          ...(publicPaths.length > 0 ? { public: publicPaths } : {}),
          ...(hiddenPaths.length > 0 ? { hidden: hiddenPaths } : {}),
          ...(editablePaths.length > 0 ? { editable: editablePaths } : {}),
          ...(promptPath !== undefined ? { promptPath } : {}),
        }
      : undefined;

  return {
    name: parsed.name,
    version: parsed.version,
    ...(parsed.description !== undefined ? { description: parsed.description } : {}),
    ...(parsed.license !== undefined ? { license: parsed.license } : {}),
    ...(parsed.main !== undefined ? { main: parsed.main } : {}),
    ...(parsed.languages !== undefined ? { languages: parsed.languages } : {}),
    ...(parsed.modelicaVersion !== undefined ? { modelicaVersion: parsed.modelicaVersion } : {}),
    ...(parsed.artifacts !== undefined ? { artifacts: parsed.artifacts } : {}),
    ...(parsed.dependencies !== undefined ? { dependencies: parsed.dependencies } : {}),
    ...(parsed.peerDependencies !== undefined ? { peerDependencies: parsed.peerDependencies } : {}),
    ...(parsed.workspaces !== undefined ? { workspaces: parsed.workspaces } : {}),
    ...(parsed.library !== undefined ? { library: parsed.library } : {}),
    rlvr: normalizedRlvr,
    ...(normalizedWorkspace !== undefined ? { workspace: normalizedWorkspace } : {}),
  };
}

function stripComments(source: string): string {
  return source.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractEquationSection(source: string): string {
  const cleaned = stripComments(source);
  const match = /\bequation\b([\s\S]*?)(?:\balgorithm\b|\bend\s+[A-Za-z_]\w*\s*;|$)/i.exec(cleaned);
  return match?.[1] ?? "";
}

function checkConfigAntiHackRules(
  source: string,
  config: Record<string, unknown>,
  targetFile: string,
): RlvrDiagnostic[] {
  const diags: RlvrDiagnostic[] = [];
  const cleaned = stripComments(source);
  const eqBody = extractEquationSection(source);

  const requiredInputs = asStringArray(config["requiredInputs"]);
  for (const inp of requiredInputs) {
    const re = new RegExp(`\\binput\\b[^;]*\\b${inp}\\b`);
    if (!re.test(cleaned)) {
      diags.push({
        code: "RLVR_MISSING_INPUT",
        severity: "error",
        file: targetFile,
        message: `Required input '${inp}' is not declared.`,
      });
    }
  }

  const requiredOutputs = asStringArray(config["requiredOutputs"]);
  for (const out of requiredOutputs) {
    const re = new RegExp(`\\boutput\\b[^;]*\\b${out}\\b`);
    if (!re.test(cleaned)) {
      diags.push({
        code: "RLVR_MISSING_OUTPUT",
        severity: "error",
        file: targetFile,
        message: `Required output '${out}' is not declared.`,
      });
    }
  }

  const forbidUnusedInputs = asStringArray(config["forbidUnusedInputs"]);
  for (const inp of forbidUnusedInputs) {
    const re = new RegExp(`\\b${inp}\\b`);
    if (!re.test(eqBody)) {
      diags.push({
        code: "RLVR_UNUSED_INPUT",
        severity: "error",
        file: targetFile,
        message: `Required feedback input '${inp}' is unused in equation section.`,
      });
    }
  }

  if (config["forbidConstantOutput"] === true) {
    const outputNames = new Set<string>(requiredOutputs);
    const outDeclRe = /\boutput\s+(?:Real|Integer|Boolean)\s+([A-Za-z_]\w*)/g;
    let m: RegExpExecArray | null;
    while ((m = outDeclRe.exec(cleaned)) !== null) {
      if (m[1]) outputNames.add(m[1]);
    }
    for (const stmt of eqBody.split(";")) {
      const s = stmt.trim();
      if (!s) continue;
      const eqMatch = /^([A-Za-z_]\w*)\s*=\s*(.+)$/.exec(s);
      if (!eqMatch) continue;
      const lhs = eqMatch[1]!;
      const rhs = eqMatch[2]!.trim();
      if (outputNames.has(lhs) && /^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(rhs)) {
        diags.push({
          code: "RLVR_CONSTANT_OUTPUT",
          severity: "error",
          file: targetFile,
          message: `Output '${lhs}' is hardcoded to constant '${rhs}'.`,
        });
      }
    }
  }

  return diags;
}

function extractNumericParam(source: string, name: string, fallback: number): number {
  const re = new RegExp(`\\bparameter\\s+Real\\s+${name}\\s*=\\s*([+-]?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)`, "i");
  const m = re.exec(stripComments(source));
  if (!m?.[1]) return fallback;
  const val = Number(m[1]);
  return Number.isFinite(val) ? val : fallback;
}

interface BuckStlSpec {
  maxOvershootFrac: number;
  maxUndershootFrac: number;
  settlingWindowSec: number;
  settlingBandFrac: number;
  dutyMin: number;
  dutyMax: number;
}

function parseBuckStlSpec(raw: unknown): BuckStlSpec | null {
  if (!isRecord(raw)) return null;
  if (typeof raw["maxOvershootFrac"] !== "number" || typeof raw["settlingBandFrac"] !== "number") {
    return null;
  }
  return {
    maxOvershootFrac: raw["maxOvershootFrac"],
    maxUndershootFrac:
      typeof raw["maxUndershootFrac"] === "number" ? raw["maxUndershootFrac"] : raw["maxOvershootFrac"],
    settlingWindowSec: typeof raw["settlingWindowSec"] === "number" ? raw["settlingWindowSec"] : 0.008,
    settlingBandFrac: raw["settlingBandFrac"],
    dutyMin: typeof raw["dutyMin"] === "number" ? raw["dutyMin"] : 0.0,
    dutyMax: typeof raw["dutyMax"] === "number" ? raw["dutyMax"] : 0.95,
  };
}

/**
 * Deterministic closed-loop ODE simulation for synchronous buck converter PI+FF controllers
 * used when a rubric gate declares buck STL or zonotope corner specs.
 */
function simulateBuckStl(
  controllerSource: string,
  params: Record<string, number | string | boolean>,
  stopTime: number,
  dt: number,
  stl: BuckStlSpec,
  overrides: { LScale?: number; CScale?: number } = {},
): { passed: boolean; rho: number; score: number } {
  const num = (k: string, def: number): number => {
    const v = params[k];
    return typeof v === "number" && Number.isFinite(v) ? v : def;
  };

  const Vin = num("Vin", 48.0);
  const Vref = num("Vref", 12.0);
  const L = num("L", 0.00022) * (overrides.LScale ?? 1.0);
  const C = num("C", 0.001) * (overrides.CScale ?? 1.0);
  const R_L = num("R_L", 0.35);
  const R_load = num("R_load", 4.0);
  const tStep = num("tStep", 0.005);
  const iLoadStep = num("iLoadStep", 3.0);
  const vInRipple = num("vInRipple", 0.3);

  const kp = extractNumericParam(controllerSource, "Kp", 0.0);
  const ki = extractNumericParam(controllerSource, "Ki", 0.0);
  const eqBody = extractEquationSection(controllerSource);
  const hasIntegral = /\bder\s*\(\s*xInt\s*\)/.test(eqBody);
  const hasFf = /\bvRef\s*\/\s*Vin\b/.test(eqBody);

  let vOut = Vref;
  let iL = Vref / R_load;
  let xInt = 0.0;

  let maxOvershoot = 0.0;
  let maxUndershoot = 0.0;
  let maxSettleErr = 0.0;
  let maxDutyViol = 0.0;

  const steps = Math.min(50_000, Math.max(100, Math.round(stopTime / Math.max(dt, 1e-6))));
  const h = stopTime / steps;

  const evalDuty = (vMeas: number, xi: number): number => {
    const err = Vref - vMeas;
    const uFf = hasFf ? Vref / Vin : 0.0;
    const uRaw = uFf + kp * err + (hasIntegral ? ki * xi : 0.0);
    return Math.min(0.95, Math.max(0.0, uRaw));
  };

  for (let i = 0; i <= steps; i++) {
    const t = i * h;
    const duty = evalDuty(vOut, xInt);
    const relErr = (vOut - Vref) / Vref;

    if (relErr > maxOvershoot) maxOvershoot = relErr;
    if (-relErr > maxUndershoot) maxUndershoot = -relErr;
    if (t >= tStep + stl.settlingWindowSec) {
      const absErr = Math.abs(relErr);
      if (absErr > maxSettleErr) maxSettleErr = absErr;
    }
    if (duty < stl.dutyMin) maxDutyViol = Math.max(maxDutyViol, stl.dutyMin - duty);
    if (duty > stl.dutyMax) maxDutyViol = Math.max(maxDutyViol, duty - stl.dutyMax);

    if (i === steps) break;

    const derivs = (timeSec: number, curIL: number, curVOut: number, curXInt: number) => {
      const d = evalDuty(curVOut, curXInt);
      const iDist = timeSec >= tStep ? iLoadStep : 0.0;
      const vRip = vInRipple * Math.sin(2.0 * Math.PI * 1000.0 * timeSec);
      const iLoad = curVOut / R_load + iDist;
      return {
        diL: (d * (Vin + vRip) - curIL * R_L - curVOut) / L,
        dvOut: (curIL - iLoad) / C,
        dxInt: hasIntegral ? Vref - curVOut : 0.0,
      };
    };

    const k1 = derivs(t, iL, vOut, xInt);
    const k2 = derivs(t + 0.5 * h, iL + 0.5 * h * k1.diL, vOut + 0.5 * h * k1.dvOut, xInt + 0.5 * h * k1.dxInt);
    iL += h * k2.diL;
    vOut += h * k2.dvOut;
    xInt += h * k2.dxInt;

    if (!Number.isFinite(vOut) || !Number.isFinite(iL) || Math.abs(vOut) > 1e4) {
      return { passed: false, rho: -1.0, score: 0.0 };
    }
  }

  const rhoOvershoot = stl.maxOvershootFrac - maxOvershoot;
  const rhoUndershoot = stl.maxUndershootFrac - maxUndershoot;
  const rhoSettle = stl.settlingBandFrac - maxSettleErr;
  const rhoDuty = -maxDutyViol;
  const rho = Math.min(rhoOvershoot, rhoUndershoot, rhoSettle, rhoDuty);
  const passed = rho >= 0;
  const score = passed ? 1.0 : Number(Math.max(0, 1 / (1 + Math.abs(rho) * 20)).toFixed(6));
  return { passed, rho, score };
}

function createPublishCiGateExecutor(): RlvrGateExecutor {
  const baseExecutor = createDefaultRlvrGateExecutor();

  return {
    async executeGate(gate: RlvrGateSpec, ctx: RlvrGateExecutionContext): Promise<RlvrGateResult> {
      const t0 = Date.now();
      const targetFile = gate.targetFile ?? ctx.primaryFile;
      const source = ctx.workspaceFiles[targetFile] ?? ctx.primarySource;

      if (gate.kind === "anti-hack" || gate.gate === 0) {
        const baseRes = await baseExecutor.executeGate(gate, ctx);
        const extraDiags = gate.config ? checkConfigAntiHackRules(source, gate.config, targetFile) : [];
        if (extraDiags.length === 0) return baseRes;
        const allDiags = [...baseRes.diagnostics, ...extraDiags];
        const passed = allDiags.filter((d) => d.severity === "error").length === 0;
        return {
          ...baseRes,
          passed,
          score: passed ? 1.0 : 0.0,
          diagnostics: allDiags,
          elapsedMs: Date.now() - t0,
        };
      }

      if ((gate.kind === "simulation-stl" || gate.gate === 3) && gate.config) {
        const buckStl = parseBuckStlSpec(gate.config["stl"]);
        if (buckStl) {
          const stopTime = typeof gate.config["stopTime"] === "number" ? gate.config["stopTime"] : 0.025;
          const dt = typeof gate.config["dt"] === "number" ? gate.config["dt"] : 0.00001;
          const sim = simulateBuckStl(source, ctx.params.all, stopTime, dt, buckStl);
          const diagnostics: RlvrDiagnostic[] = sim.passed
            ? []
            : [
                {
                  code: "RLVR_STL_VIOLATION",
                  severity: "error",
                  file: targetFile,
                  message: `Closed-loop STL specification violated (rho=${sim.rho.toFixed(5)}).`,
                },
              ];
          return {
            gateId: gate.id,
            gate: gate.gate,
            kind: gate.kind,
            passed: sim.passed,
            score: sim.score,
            weight: gate.weight,
            elapsedMs: Date.now() - t0,
            diagnostics,
            details: { rho: sim.rho },
          };
        }
      }

      if ((gate.kind === "formal-zonotope" || gate.gate === 4) && gate.config) {
        const perturb = gate.config["perturbationFrac"];
        if (typeof perturb === "number" && perturb > 0) {
          // Find sibling STL spec if declared in rubric
          const simGate = ctx.manifest.rlvr?.rubric?.gates.find((g) => g.kind === "simulation-stl" || g.gate === 3);
          const buckStl = simGate?.config ? parseBuckStlSpec(simGate.config["stl"]) : null;
          if (buckStl) {
            const stopTime = typeof simGate?.config?.["stopTime"] === "number" ? simGate.config["stopTime"] : 0.025;
            const dt = typeof simGate?.config?.["dt"] === "number" ? simGate.config["dt"] : 0.00001;
            const corners = [
              { LScale: 1 - perturb, CScale: 1 - perturb },
              { LScale: 1 - perturb, CScale: 1 + perturb },
              { LScale: 1 + perturb, CScale: 1 - perturb },
              { LScale: 1 + perturb, CScale: 1 + perturb },
            ];
            let minRho = Infinity;
            let passedCount = 0;
            for (const c of corners) {
              const res = simulateBuckStl(source, ctx.params.all, stopTime, dt, buckStl, c);
              if (res.rho < minRho) minRho = res.rho;
              if (res.passed) passedCount++;
            }
            const passed = passedCount === corners.length && minRho >= 0;
            return {
              gateId: gate.id,
              gate: gate.gate,
              kind: gate.kind,
              passed,
              score: Number((passedCount / corners.length).toFixed(6)),
              weight: gate.weight,
              elapsedMs: Date.now() - t0,
              diagnostics: passed
                ? []
                : [
                    {
                      code: "RLVR_ZONOTOPE_VIOLATION",
                      severity: "error",
                      file: targetFile,
                      message: `Zonotope corner robustness failed (${passedCount}/${corners.length} corners passed, minRho=${minRho.toFixed(5)}).`,
                    },
                  ],
              details: { minCornerRho: minRho, passedCorners: passedCount, totalCorners: corners.length },
            };
          }
        }
      }

      return baseExecutor.executeGate(gate, ctx);
    },
    ...(baseExecutor.checkDiagnostics ? { checkDiagnostics: baseExecutor.checkDiagnostics } : {}),
    ...(baseExecutor.runPublicSim ? { runPublicSim: baseExecutor.runPublicSim } : {}),
  };
}

function sortJsonKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonKeysDeep);
  }
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v !== undefined) {
        sorted[key] = sortJsonKeysDeep(v);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Evaluates a published library directory for RLVR Anti-Hack Publish CI.
 * Returns `null` immediately for normal non-RLVR packages (zero overhead).
 */
export async function evaluatePublishedRlvrEnvironment(libraryPath: string): Promise<RlvrPublishCiReport | null> {
  const manifestPath = path.join(libraryPath, MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) {
    return null;
  }

  const rawYaml = fs.readFileSync(manifestPath, "utf-8");
  const parsedManifest = parseModelScriptYaml(rawYaml, manifestPath);
  if (!parsedManifest.rlvr) {
    return null;
  }

  const manifestSha256 = crypto.createHash("sha256").update(rawYaml, "utf8").digest("hex");
  const normalizedManifest = normalizeRlvrManifest(parsedManifest);
  const workspaceFiles = loadWorkspaceFiles(libraryPath);

  const ciResult = await runPublishAntiHackCi(normalizedManifest, workspaceFiles, createPublishCiGateExecutor());

  // Strictly redact manifest for public Hub Environment Cards
  const redactedManifest = redactManifestForAgent(normalizedManifest);
  if (redactedManifest.rlvr) {
    const rlvrAny = redactedManifest.rlvr as unknown as Record<string, unknown>;
    delete rlvrAny["rubric"];
    delete rlvrAny["checks"];
    delete rlvrAny["hiddenFiles"];
    if (isRecord(rlvrAny["procedural"])) {
      delete rlvrAny["procedural"]["hiddenParams"];
    }
  }
  if (redactedManifest.workspace) {
    delete redactedManifest.workspace.hidden;
  }

  const rlvrSection = normalizedManifest.rlvr!;
  const procedural = Boolean(rlvrSection.procedural && Object.keys(rlvrSection.procedural.params ?? {}).length > 0);
  const sealedEval = Boolean(rlvrSection.sandbox?.sealedEval ?? true);
  const passed = ciResult.tier !== "failed";

  return {
    isRlvrEnvironment: true,
    name: normalizedManifest.name,
    version: normalizedManifest.version,
    modality: rlvrSection.modality,
    episodeMode: rlvrSection.episode.mode,
    procedural,
    sealedEval,
    ciBadge: ciResult.tier,
    passed,
    p50Ms: ciResult.p50Ms,
    p95Ms: ciResult.p95Ms,
    manifestSha256,
    redactedManifest,
    cases: ciResult.cases.map((c) => ({
      category: c.category,
      name: c.name,
      seed: c.seed,
      passedExpectation: c.passedExpectation,
      hardPass: c.hardPass,
      reward: c.reward,
      elapsedMs: c.elapsedMs,
      ...(c.fastFailedAtGate !== undefined ? { fastFailedAtGate: c.fastFailedAtGate } : {}),
      ...(c.reason !== undefined ? { reason: c.reason } : {}),
    })),
  };
}

/**
 * Writes the strictly redacted RLVR Environment Card artifact to `.modelscript/rlvr-card.json`
 * as deterministic sorted JSON for the Hub UI and lockfile consumers.
 */
export function writeRlvrCardArtifact(libraryPath: string, report: RlvrPublishCiReport): string {
  const artifactDir = path.join(libraryPath, ".modelscript");
  fs.mkdirSync(artifactDir, { recursive: true });
  const artifactPath = path.join(artifactDir, "rlvr-card.json");

  // Defense-in-depth redaction before persisting to disk
  const safeManifest = redactManifestForAgent(report.redactedManifest);
  const cardPayload: RlvrPublishCiReport = {
    ...report,
    redactedManifest: safeManifest,
  };

  const deterministicJson = JSON.stringify(sortJsonKeysDeep(cardPayload), null, 2) + "\n";
  fs.writeFileSync(artifactPath, deterministicJson, "utf-8");
  return artifactPath;
}
