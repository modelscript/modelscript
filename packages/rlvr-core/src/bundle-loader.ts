// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/rlvr-core — Custom `env.json` + `rubric.json` Bundle Loader & Registry.
 *
 * Supports:
 *   1. Directory bundles containing `env.json` + `rubric.json` (canonical `RlvrEnvSpec`
 *      or Workbench `RlvrEnvConfigJson` + `RlvrRubricConfigJson`).
 *   2. Combined `bundle.json` files matching `RlvrRolloutReplaySection.tsx`'s exported
 *      `{ env, rubric }` payload or flat `RlvrEnvSpec`.
 *   3. Relative `publicFiles` / `hiddenFiles` path resolution on disk when `content` is
 *      omitted, with strict path-traversal containment inside the bundle directory.
 *   4. In-memory custom environment registry integrated with `catalog.ts`.
 */

import { MANIFEST_FILENAME, parseModelScriptYaml, type ModelScriptManifest } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import type {
  RlvrDialect,
  RlvrEnvFile,
  RlvrEnvSpec,
  RlvrEnvSummary,
  RlvrPerturbationCorner,
  RlvrRubricGateKind,
  RlvrRubricGateSpec,
  RlvrRubricSpec,
  RlvrSandboxLimits,
  RlvrSimulationConfig,
} from "./schema.js";

const VALID_GATE_KINDS = new Set<RlvrRubricGateKind>([
  "syntax",
  "reward_hacking",
  "stl",
  "step_response",
  "spice_tran",
  "spice_op",
  "cad_clearance",
  "gdt_zonotope",
  "powergrid_n1",
  "b2b_equivalence",
]);

const customRlvrEnvRegistry = new Map<string, RlvrEnvSpec>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function cloneRlvrEnvSpec(spec: RlvrEnvSpec): RlvrEnvSpec {
  return JSON.parse(JSON.stringify(spec)) as RlvrEnvSpec;
}

function readJsonFile(filePath: string, label: string): unknown {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err: unknown) {
    throw new Error(`Failed to read ${label} at '${filePath}': ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (err: unknown) {
    throw new Error(`Invalid JSON in ${label} at '${filePath}': ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
}

function deriveEntryFileFromSourceUri(sourceUri: string): string | undefined {
  const withoutHash = sourceUri.split("#")[0]?.split("?")[0] ?? "";
  const normalized = withoutHash.replaceAll("\\", "/");
  const segments = normalized.split("/").filter((s) => s.length > 0);
  const last = segments[segments.length - 1];
  return last && last.length > 0 ? last : undefined;
}

function deriveFamilyAndVersion(id: string): { family: string; version: string } {
  const match = /^(?:[^/]+\/)?([^@]+)@(.+)$/.exec(id);
  if (match && match[1] && match[2]) {
    return { family: match[1], version: match[2] };
  }
  const slashIdx = id.lastIndexOf("/");
  return {
    family: slashIdx >= 0 ? id.slice(slashIdx + 1) || id : id,
    version: "1.0.0",
  };
}

function extractFirstModelicaClassName(source: string): string | undefined {
  const match = /\b(?:model|block|package|class)\s+([A-Za-z_]\w*)/.exec(source);
  return match?.[1];
}

function resolveDiskFileContent(dirPath: string, relPath: string, envId: string): string {
  const resolvedRoot = path.resolve(dirPath);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  const relativeCheck = path.relative(resolvedRoot, resolvedTarget);
  if (
    path.isAbsolute(relPath) ||
    relativeCheck === "" ||
    relativeCheck.startsWith("..") ||
    path.isAbsolute(relativeCheck)
  ) {
    throw new Error(
      `Invalid relative file path '${relPath}' in RLVR env '${envId}': must stay within '${resolvedRoot}'.`,
    );
  }
  if (!fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isFile()) {
    throw new Error(`Referenced file '${relPath}' not found for RLVR env '${envId}' at '${resolvedTarget}'.`);
  }
  return fs.readFileSync(resolvedTarget, "utf8");
}

function resolveFileEntries(
  rawFiles: unknown,
  dirPath: string,
  envId: string,
  defaultEditable: boolean,
  publicHarnessFile?: string,
): RlvrEnvFile[] {
  if (rawFiles === undefined) {
    return [];
  }
  if (!Array.isArray(rawFiles)) {
    throw new Error(`Invalid RLVR env '${envId}': expected 'publicFiles'/'hiddenFiles' to be an array.`);
  }

  const resolved: RlvrEnvFile[] = [];
  for (const item of rawFiles) {
    let rawPath: string | undefined;
    let content: string | undefined;
    let diskRelPath: string | undefined;
    let description: string | undefined;
    let editableOverride: boolean | undefined;

    if (typeof item === "string") {
      rawPath = nonEmptyString(item);
      diskRelPath = rawPath;
    } else if (isRecord(item)) {
      rawPath = nonEmptyString(item["path"]);
      diskRelPath = nonEmptyString(item["file"]) ?? nonEmptyString(item["contentPath"]) ?? rawPath;
      if (typeof item["content"] === "string") {
        content = item["content"];
      }
      if (typeof item["description"] === "string") {
        description = item["description"];
      }
      if (typeof item["editable"] === "boolean") {
        editableOverride = item["editable"];
      }
    }

    if (!rawPath) {
      throw new Error(`Invalid file entry in RLVR env '${envId}': missing non-empty 'path'.`);
    }

    if (content === undefined) {
      content = resolveDiskFileContent(dirPath, diskRelPath ?? rawPath, envId);
    }

    const normalizedPath = rawPath.replaceAll("\\", "/").replace(/^\.\//, "");
    const editable = defaultEditable
      ? (editableOverride ?? (normalizedPath === publicHarnessFile ? false : true))
      : false;

    const entry: RlvrEnvFile = {
      path: normalizedPath,
      content,
      editable,
    };
    if (description !== undefined) {
      entry.description = description;
    }
    resolved.push(entry);
  }
  return resolved;
}

interface AuthoringBound {
  name: string;
  nominal: number;
  min: number;
  max: number;
}

function parseAuthoringBounds(raw: unknown): AuthoringBound[] {
  if (!Array.isArray(raw)) return [];
  const out: AuthoringBound[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const name = nonEmptyString(item["name"]);
    const nominal = finiteNumber(item["nominal"]);
    const min = finiteNumber(item["min"]);
    const max = finiteNumber(item["max"]);
    if (name && nominal !== undefined && min !== undefined && max !== undefined) {
      out.push({ name, nominal, min, max });
    }
  }
  return out;
}

function normalizeRubricSpec(
  rawRubric: unknown,
  envId: string,
  dialect: RlvrDialect,
  modelName: string | undefined,
  parameters: Record<string, number>,
  bounds: readonly AuthoringBound[],
): RlvrRubricSpec {
  if (!isRecord(rawRubric)) {
    throw new Error(`Missing required RLVR env field 'rubric' in '${envId}'.`);
  }

  const passThreshold = finiteNumber(rawRubric["passThreshold"]);
  if (passThreshold !== undefined && (passThreshold < 0 || passThreshold > 1)) {
    throw new Error(`Invalid rubric passThreshold (${passThreshold}) in RLVR env '${envId}': must be in [0, 1].`);
  }

  // Canonical RlvrRubricSpec with `gates` array
  if (Array.isArray(rawRubric["gates"])) {
    const rawGates = rawRubric["gates"];
    if (rawGates.length === 0) {
      throw new Error(`Invalid rubric in RLVR env '${envId}': 'gates' must be a non-empty array.`);
    }
    const gates: RlvrRubricGateSpec[] = [];
    for (const g of rawGates) {
      if (!isRecord(g)) {
        throw new Error(`Invalid rubric gate entry in RLVR env '${envId}': expected object.`);
      }
      const gateId = nonEmptyString(g["id"]);
      const kind = nonEmptyString(g["kind"]) as RlvrRubricGateKind | undefined;
      const weight = finiteNumber(g["weight"]);
      if (!gateId || !kind || !VALID_GATE_KINDS.has(kind) || weight === undefined || !isRecord(g["config"])) {
        throw new Error(
          `Invalid rubric gate '${gateId ?? "unknown"}' in RLVR env '${envId}': requires valid id, kind, numeric weight, and config.`,
        );
      }
      const gateObj: Record<string, unknown> = {
        id: gateId,
        kind,
        weight,
        config: g["config"],
      };
      if (typeof g["required"] === "boolean") {
        gateObj["required"] = g["required"];
      }
      gates.push(gateObj as unknown as RlvrRubricGateSpec);
    }

    return {
      schemaVersion: "1.0.0",
      passThreshold: passThreshold ?? 0.85,
      requireNoRewardHacking:
        typeof rawRubric["requireNoRewardHacking"] === "boolean" ? rawRubric["requireNoRewardHacking"] : true,
      gates,
    };
  }

  // Workbench RlvrRubricConfigJson format exported by RlvrRolloutReplaySection.tsx
  if (isRecord(rawRubric["weights"])) {
    const weights = rawRubric["weights"];
    const parseWeight = Math.max(0, finiteNumber(weights["parse"]) ?? 1.0);
    const diagWeight = Math.max(0, finiteNumber(weights["diagnostics"]) ?? 0.0);
    const stlSimWeight = Math.max(0, finiteNumber(weights["stlSimulation"]) ?? 0.0);
    const cadWeight = Math.max(0, finiteNumber(weights["cadClearance"]) ?? 0.0);
    const gdtWeight = Math.max(0, finiteNumber(weights["gdt"]) ?? 0.0);
    const guardWeight = Math.max(0, finiteNumber(weights["rewardHackingGuard"]) ?? 1.0);

    const antiHack = isRecord(rawRubric["antiRewardHacking"]) ? rawRubric["antiRewardHacking"] : {};
    const requireNoRewardHacking =
      typeof antiHack["forbidTrivialConstantOutput"] === "boolean" ? antiHack["forbidTrivialConstantOutput"] : true;
    const requireSymbolCoverage =
      typeof antiHack["requireSymbolCoverage"] === "boolean" ? antiHack["requireSymbolCoverage"] : true;

    const gates: RlvrRubricGateSpec[] = [];
    const syntaxWeight = Number((parseWeight + diagWeight).toFixed(4));
    if (syntaxWeight > 0) {
      const syntaxConfig: { dialect: RlvrDialect; modelName?: string } = { dialect };
      if (modelName) {
        syntaxConfig.modelName = modelName;
      }
      gates.push({
        id: "syntax",
        kind: "syntax",
        weight: syntaxWeight,
        required: true,
        config: syntaxConfig,
      });
    }

    if (guardWeight > 0) {
      const requiredSymbols = requireSymbolCoverage
        ? [...(modelName ? [modelName] : []), ...bounds.slice(0, 4).map((b) => b.name)]
        : [];
      gates.push({
        id: "reward-hacking",
        kind: "reward_hacking",
        weight: guardWeight,
        required: true,
        config: {
          dialect,
          ...(requiredSymbols.length > 0 ? { requiredSymbols } : {}),
          minTokenCount: 10,
        },
      });
    }

    const lowerDialect = dialect.toLowerCase();
    if (stlSimWeight > 0 && lowerDialect === "modelica" && isRecord(rawRubric["stlSpec"])) {
      const stlSpec = rawRubric["stlSpec"];
      const signal = nonEmptyString(stlSpec["targetSignal"]) ?? "y";
      const target = parameters["T_set"] ?? parameters["setpoint"] ?? parameters["r"] ?? parameters[signal] ?? 1.0;
      gates.push({
        id: "step-response",
        kind: "step_response",
        weight: stlSimWeight,
        required: true,
        config: {
          signal,
          target,
          maxOvershootPct: finiteNumber(stlSpec["overshootMaxPct"]) ?? 10,
          maxSettlingTime: finiteNumber(stlSpec["settlingTimeMaxSec"]) ?? 5,
        },
      });
    }

    if (cadWeight > 0 && (lowerDialect === "scad" || lowerDialect === "cad")) {
      gates.push({
        id: "cad-clearance",
        kind: "cad_clearance",
        weight: cadWeight,
        required: true,
        config: {
          defaultMinClearance: parameters["minClearance"] ?? 1.0,
        },
      });
    }

    if (gdtWeight > 0 && (lowerDialect === "scad" || lowerDialect === "cad") && bounds.length > 0) {
      gates.push({
        id: "gdt-zonotope",
        kind: "gdt_zonotope",
        weight: gdtWeight,
        required: false,
        config: {
          constraints: bounds.map((b, idx) => ({
            id: `gdt_${b.name}_${idx}`,
            paramName: b.name,
            min: b.min,
            max: b.max,
            halfWidth: Math.max(0.05, Number(((b.max - b.min) * 0.05).toFixed(4))),
          })),
        },
      });
    }

    if (gates.length === 0) {
      gates.push({
        id: "syntax",
        kind: "syntax",
        weight: 1.0,
        required: true,
        config: { dialect },
      });
    }

    return {
      schemaVersion: "1.0.0",
      passThreshold: passThreshold ?? 0.8,
      requireNoRewardHacking,
      gates,
    };
  }

  throw new Error(`Invalid RLVR rubric in '${envId}': expected 'gates' array or 'weights' object.`);
}

function normalizeParameters(rawParams: unknown, bounds: readonly AuthoringBound[]): Record<string, number> {
  const params: Record<string, number> = {};
  if (isRecord(rawParams)) {
    for (const [k, v] of Object.entries(rawParams)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        params[k] = v;
      }
    }
    return params;
  }
  for (const b of bounds) {
    params[b.name] = b.nominal;
  }
  return params;
}

function normalizeLimits(rawLimits: unknown, rawMaxSteps: unknown): RlvrSandboxLimits {
  const rec = isRecord(rawLimits) ? rawLimits : {};
  const fuel = finiteNumber(rec["fuelBudget"]);
  const mem = finiteNumber(rec["memoryLimitBytes"]);
  const timeout = finiteNumber(rec["timeoutMs"]);
  const maxSteps = finiteNumber(rec["maxSteps"]) ?? finiteNumber(rawMaxSteps);
  return {
    fuelBudget: fuel && fuel > 0 ? fuel : 200_000,
    memoryLimitBytes: mem && mem > 0 ? mem : 64 * 1024 * 1024,
    timeoutMs: timeout && timeout > 0 ? timeout : 10_000,
    maxSteps: maxSteps && maxSteps > 0 ? maxSteps : 16,
  };
}

function normalizeSimulation(rawSim: unknown): RlvrSimulationConfig | undefined {
  if (!isRecord(rawSim)) return undefined;
  const sim: RlvrSimulationConfig = {};
  const startTime = finiteNumber(rawSim["startTime"]);
  const stopTime = finiteNumber(rawSim["stopTime"]);
  const step = finiteNumber(rawSim["step"]);
  const solver = nonEmptyString(rawSim["solver"]);
  if (startTime !== undefined) sim.startTime = startTime;
  if (stopTime !== undefined) sim.stopTime = stopTime;
  if (step !== undefined) sim.step = step;
  if (solver !== undefined) sim.solver = solver;
  return Object.keys(sim).length > 0 ? sim : undefined;
}

function normalizeCorners(rawCorners: unknown): RlvrPerturbationCorner[] | undefined {
  if (!Array.isArray(rawCorners) || rawCorners.length === 0) return undefined;
  const corners: RlvrPerturbationCorner[] = [];
  for (const c of rawCorners) {
    if (!isRecord(c)) continue;
    const cornerId = nonEmptyString(c["id"]);
    if (!cornerId) continue;
    const corner: RlvrPerturbationCorner = { id: cornerId };
    if (typeof c["description"] === "string") {
      corner.description = c["description"];
    }
    if (isRecord(c["paramOverrides"])) {
      const overrides: Record<string, number> = {};
      for (const [k, v] of Object.entries(c["paramOverrides"])) {
        if (typeof v === "number" && Number.isFinite(v)) {
          overrides[k] = v;
        }
      }
      corner.paramOverrides = overrides;
    }
    if (isRecord(c["hiddenOverrides"])) {
      const hiddenOverrides: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(c["hiddenOverrides"])) {
        if (typeof v === "string" || (typeof v === "number" && Number.isFinite(v))) {
          hiddenOverrides[k] = v;
        }
      }
      corner.hiddenOverrides = hiddenOverrides;
    }
    corners.push(corner);
  }
  return corners.length > 0 ? corners : undefined;
}

/**
 * Validates and normalizes an `RlvrEnvSpec` (already in memory or loaded from JSON).
 * Throws a descriptive error if required fields (`id`, `dialect`, `entryFile`, `rubric`) are missing.
 */
export function validateRlvrEnvSpec(spec: RlvrEnvSpec): RlvrEnvSpec {
  if (!isRecord(spec)) {
    throw new Error("Invalid RLVR env specification: expected object.");
  }
  const id = nonEmptyString(spec.id);
  if (!id) {
    throw new Error("Missing required RLVR env field 'id'.");
  }
  const dialect = nonEmptyString(spec.dialect);
  if (!dialect) {
    throw new Error(`Missing required RLVR env field 'dialect' in '${id}'.`);
  }
  const entryFile = nonEmptyString(spec.entryFile);
  if (!entryFile) {
    throw new Error(`Missing required RLVR env field 'entryFile' in '${id}'.`);
  }
  if (!Array.isArray(spec.publicFiles) || spec.publicFiles.length === 0) {
    throw new Error(`Invalid RLVR env '${id}': 'publicFiles' must be a non-empty array.`);
  }
  const normalizedRubric = normalizeRubricSpec(spec.rubric, id, dialect, spec.modelName, spec.parameters ?? {}, []);
  return {
    ...cloneRlvrEnvSpec(spec),
    id,
    dialect,
    entryFile,
    rubric: normalizedRubric,
  };
}

function parseBundleObject(rawEnvInput: unknown, rawRubricInput: unknown, dirPath: string): RlvrEnvSpec {
  if (!isRecord(rawEnvInput)) {
    throw new Error(`Invalid RLVR env bundle in '${dirPath}': expected JSON object.`);
  }

  const id = nonEmptyString(rawEnvInput["id"]) ?? nonEmptyString(rawEnvInput["envId"]);
  if (!id) {
    throw new Error(`Missing required RLVR env field 'id' (or 'envId') in '${dirPath}'.`);
  }

  const dialect = nonEmptyString(rawEnvInput["dialect"]);
  if (!dialect) {
    throw new Error(`Missing required RLVR env field 'dialect' for '${id}' in '${dirPath}'.`);
  }

  const sourceUri = nonEmptyString(rawEnvInput["sourceUri"]);
  const rawEntryFile = nonEmptyString(rawEnvInput["entryFile"]);
  const entryFile = rawEntryFile ?? (sourceUri ? deriveEntryFileFromSourceUri(sourceUri) : undefined);
  if (!entryFile) {
    throw new Error(`Missing required RLVR env field 'entryFile' for '${id}' in '${dirPath}'.`);
  }

  const publicHarnessFile = nonEmptyString(rawEnvInput["publicHarnessFile"]);
  const hiddenHarnessFile = nonEmptyString(rawEnvInput["hiddenHarnessFile"]);

  let publicFiles = resolveFileEntries(rawEnvInput["publicFiles"], dirPath, id, true, publicHarnessFile);
  if (publicFiles.length === 0 && typeof rawEnvInput["sourceCode"] === "string") {
    publicFiles = [
      {
        path: entryFile.replaceAll("\\", "/"),
        content: rawEnvInput["sourceCode"],
        editable: true,
      },
    ];
  }
  if (publicFiles.length === 0) {
    throw new Error(
      `Missing public files for RLVR env '${id}' in '${dirPath}': provide 'publicFiles' or 'sourceCode'.`,
    );
  }

  const hiddenFiles = resolveFileEntries(rawEnvInput["hiddenFiles"], dirPath, id, false);

  const bounds = parseAuthoringBounds(rawEnvInput["perturbationBounds"]);
  const parameters = normalizeParameters(rawEnvInput["parameters"], bounds);

  const entryContent = publicFiles.find((f) => f.path === entryFile)?.content ?? "";
  const modelName =
    nonEmptyString(rawEnvInput["modelName"]) ??
    (dialect.toLowerCase() === "modelica" ? extractFirstModelicaClassName(entryContent) : undefined);

  const rubricCandidate = rawRubricInput !== undefined ? rawRubricInput : rawEnvInput["rubric"];
  const rubric = normalizeRubricSpec(rubricCandidate, id, dialect, modelName, parameters, bounds);

  const derived = deriveFamilyAndVersion(id);
  const spec: RlvrEnvSpec = {
    schemaVersion: "1.0.0",
    id,
    family: nonEmptyString(rawEnvInput["family"]) ?? derived.family,
    version: nonEmptyString(rawEnvInput["version"]) ?? derived.version,
    title: nonEmptyString(rawEnvInput["title"]) ?? id,
    description: typeof rawEnvInput["description"] === "string" ? rawEnvInput["description"] : "",
    dialect,
    seed: finiteNumber(rawEnvInput["seed"]) ?? 42,
    entryFile: entryFile.replaceAll("\\", "/"),
    parameters,
    publicFiles,
    hiddenFiles,
    prompt:
      typeof rawEnvInput["prompt"] === "string"
        ? rawEnvInput["prompt"]
        : `Solve '${entryFile}' (${dialect}) for RLVR environment '${id}'.`,
    rubric,
    limits: normalizeLimits(rawEnvInput["limits"], rawEnvInput["maxSteps"]),
  };

  if (modelName !== undefined) spec.modelName = modelName;
  if (publicHarnessFile !== undefined) spec.publicHarnessFile = publicHarnessFile;
  if (hiddenHarnessFile !== undefined) spec.hiddenHarnessFile = hiddenHarnessFile;

  const corners = normalizeCorners(rawEnvInput["corners"]);
  if (corners !== undefined) spec.corners = corners;

  const simulation = normalizeSimulation(rawEnvInput["simulation"]);
  if (simulation !== undefined) spec.simulation = simulation;

  return spec;
}

function collectDirFilesRecursive(dirPath: string, currentRel = ""): string[] {
  const targetDir = currentRel ? path.join(dirPath, currentRel) : dirPath;
  const entries = fs.readdirSync(targetDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".cache") {
      continue;
    }
    const rel = currentRel ? `${currentRel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectDirFilesRecursive(dirPath, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]!;
    if (ch === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re);
}

function expandManifestFilePatterns(
  patterns: readonly string[],
  dirPath: string,
  envId: string,
  editableSet: ReadonlySet<string>,
  defaultEditable: boolean,
): RlvrEnvFile[] {
  const out: RlvrEnvFile[] = [];
  const seen = new Set<string>();
  let allFilesCache: string[] | null = null;

  for (const rawPattern of patterns) {
    const norm = rawPattern.replaceAll("\\", "/").replace(/^\.\//, "");
    if (!norm || norm.startsWith("/") || norm.split("/").includes("..")) {
      throw new Error(`Invalid relative file pattern '${rawPattern}' in RLVR manifest '${envId}'.`);
    }

    if (norm.includes("*") || norm.includes("?")) {
      if (!allFilesCache) {
        allFilesCache = collectDirFilesRecursive(dirPath);
      }
      const re = globToRegExp(norm);
      for (const rel of allFilesCache) {
        if (re.test(rel) && !seen.has(rel)) {
          seen.add(rel);
          out.push({
            path: rel,
            content: resolveDiskFileContent(dirPath, rel, envId),
            editable: defaultEditable ? editableSet.has(rel) : false,
          });
        }
      }
    } else if (!seen.has(norm)) {
      seen.add(norm);
      out.push({
        path: norm,
        content: resolveDiskFileContent(dirPath, norm, envId),
        editable: defaultEditable ? (editableSet.size > 0 ? editableSet.has(norm) : true) : false,
      });
    }
  }

  return out;
}

function inferDialectFromPath(filePath: string | undefined): RlvrDialect | undefined {
  if (!filePath) return undefined;
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".mo")) return "modelica";
  if (lower.endsWith(".scad")) return "scad";
  if (lower.endsWith(".sp") || lower.endsWith(".cir") || lower.endsWith(".spice")) return "spice";
  if (lower.endsWith(".json")) return "powergrid";
  return undefined;
}

function extractProceduralParamDefaults(
  rawObj: unknown,
  filterVisibility?: "public" | "hidden",
): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(rawObj)) return out;
  for (const [name, specRaw] of Object.entries(rawObj)) {
    if (!isRecord(specRaw)) continue;
    if (filterVisibility && specRaw["visibility"] && specRaw["visibility"] !== filterVisibility) {
      continue;
    }
    const nominal = finiteNumber(specRaw["nominal"]);
    const min = finiteNumber(specRaw["min"]);
    const max = finiteNumber(specRaw["max"]);
    if (nominal !== undefined) {
      out[name] = nominal;
    } else if (min !== undefined && max !== undefined) {
      out[name] = Number(((min + max) / 2).toFixed(6));
    } else if (Array.isArray(specRaw["values"]) && finiteNumber(specRaw["values"][0]) !== undefined) {
      out[name] = finiteNumber(specRaw["values"][0])!;
    }
  }
  return out;
}

function interpolatePublicParamPlaceholders(content: string, publicParams: Record<string, number>): string {
  return content.replace(/\$\{([A-Za-z_]\w*)\}/g, (full, key: string) => {
    const val = publicParams[key];
    return val !== undefined ? String(val) : full;
  });
}

function normalizeYamlRubric(
  rawRubric: unknown,
  envId: string,
  dialect: RlvrDialect,
  modelName: string | undefined,
  parameters: Record<string, number>,
): RlvrRubricSpec {
  if (!isRecord(rawRubric)) {
    return {
      schemaVersion: "1.0.0",
      passThreshold: 0.85,
      requireNoRewardHacking: true,
      gates: [
        {
          id: "syntax",
          kind: "syntax",
          weight: 0.5,
          required: true,
          config: { dialect, ...(modelName ? { modelName } : {}) },
        },
        {
          id: "reward-hacking",
          kind: "reward_hacking",
          weight: 0.5,
          required: true,
          config: { dialect, minTokenCount: 10 },
        },
      ],
    };
  }

  const passThreshold = finiteNumber(rawRubric["passThreshold"]) ?? 0.85;
  const gates: RlvrRubricGateSpec[] = [];
  const lowerDialect = dialect.toLowerCase();

  const rawGates = rawRubric["gates"];
  if (Array.isArray(rawGates)) {
    // Array of RlvrGateSpec (either canonical or runtime modelscript.yaml format)
    const isCanonical = rawGates.every(
      (g) =>
        isRecord(g) &&
        typeof g["kind"] === "string" &&
        VALID_GATE_KINDS.has(g["kind"] as RlvrRubricGateKind) &&
        isRecord(g["config"]),
    );
    if (isCanonical && rawGates.length > 0) {
      return normalizeRubricSpec(rawRubric, envId, dialect, modelName, parameters, []);
    }

    for (const g of rawGates) {
      if (!isRecord(g)) continue;
      const id = nonEmptyString(g["id"]) ?? `gate_${gates.length}`;
      const rawKind = nonEmptyString(g["kind"]) ?? "custom";
      const gateDialect = nonEmptyString(g["dialect"]) ?? dialect;
      const weight = finiteNumber(g["weight"]) ?? 0.25;
      const required = typeof g["required"] === "boolean" ? g["required"] : true;
      const requiredSymbols = Array.isArray(g["requiredSymbols"])
        ? g["requiredSymbols"].filter((s): s is string => typeof s === "string")
        : undefined;

      if (rawKind === "anti-hack") {
        gates.push({
          id,
          kind: "reward_hacking",
          weight: weight > 0 ? weight : 0.15,
          required,
          config: {
            dialect: gateDialect,
            ...(requiredSymbols && requiredSymbols.length > 0 ? { requiredSymbols } : {}),
            minTokenCount: finiteNumber(g["minTokenCount"]) ?? 10,
          },
        });
      } else if (rawKind === "parse-type-lint") {
        gates.push({
          id,
          kind: "syntax",
          weight: weight > 0 ? weight : 0.15,
          required,
          config: {
            dialect: gateDialect,
            ...(modelName ? { modelName } : {}),
          },
        });
      } else if (rawKind === "simulation-stl") {
        if (isRecord(g["stlFormula"])) {
          gates.push({
            id,
            kind: "stl",
            weight: weight > 0 ? weight : 0.5,
            required,
            config: { formula: g["stlFormula"] as never },
          });
        } else {
          gates.push({
            id,
            kind: "syntax",
            weight: weight > 0 ? weight : 0.4,
            required,
            config: { dialect: gateDialect, ...(modelName ? { modelName } : {}) },
          });
        }
      } else if (rawKind === "custom" && (lowerDialect === "scad" || lowerDialect === "cad")) {
        if (id.includes("gdt") && Object.keys(parameters).length > 0) {
          gates.push({
            id,
            kind: "gdt_zonotope",
            weight: weight > 0 ? weight : 0.3,
            required: false,
            config: {
              constraints: Object.entries(parameters)
                .slice(0, 3)
                .map(([paramName, val], idx) => ({
                  id: `gdt_${paramName}_${idx}`,
                  paramName,
                  min: Number((val * 0.5).toFixed(4)),
                  max: Number((val * 1.5).toFixed(4)),
                  halfWidth: Math.max(0.05, Number((Math.abs(val) * 0.05).toFixed(4))),
                })),
            },
          });
        } else {
          gates.push({
            id,
            kind: "cad_clearance",
            weight: weight > 0 ? weight : 0.5,
            required,
            config: {
              defaultMinClearance: 0,
              minVolume: 1,
            },
          });
        }
      } else {
        gates.push({
          id,
          kind: "syntax",
          weight: weight > 0 ? weight : 0.25,
          required,
          config: { dialect: gateDialect, ...(modelName ? { modelName } : {}) },
        });
      }
    }
  } else if (isRecord(rawGates)) {
    // Map-style gates (e.g. rlvr-buck-controller/modelscript.yaml)
    for (const [key, g] of Object.entries(rawGates)) {
      if (!isRecord(g)) continue;
      const weight = finiteNumber(g["weight"]) ?? 0.25;
      const lowerKey = key.toLowerCase();
      if (lowerKey.includes("antihack") || lowerKey.includes("parse")) {
        const reqIn = Array.isArray(g["requiredInputs"])
          ? g["requiredInputs"].filter((s): s is string => typeof s === "string")
          : [];
        const reqOut = Array.isArray(g["requiredOutputs"])
          ? g["requiredOutputs"].filter((s): s is string => typeof s === "string")
          : [];
        const requiredSymbols = [...reqIn, ...reqOut];
        gates.push({
          id: key,
          kind: "reward_hacking",
          weight,
          required: true,
          config: {
            dialect,
            ...(requiredSymbols.length > 0 ? { requiredSymbols } : {}),
            minTokenCount: 10,
          },
        });
      } else if (lowerKey.includes("blt")) {
        gates.push({
          id: key,
          kind: "syntax",
          weight,
          required: true,
          config: { dialect, ...(modelName ? { modelName } : {}) },
        });
      } else if (lowerKey.includes("stl") || lowerKey.includes("sim")) {
        const stl = isRecord(g["stl"]) ? g["stl"] : {};
        const target = parameters["Vref"] ?? parameters["r"] ?? parameters["setpoint"] ?? 1.0;
        const maxOver = (finiteNumber(stl["maxOvershootFrac"]) ?? 0.15) * 100;
        const maxSettle = finiteNumber(stl["settlingWindowSec"]) ?? finiteNumber(g["stopTime"]) ?? 5.0;
        if (lowerDialect === "modelica") {
          gates.push({
            id: key,
            kind: "step_response",
            weight,
            required: true,
            config: {
              signal: "vOut",
              target,
              maxOvershootPct: maxOver,
              maxSettlingTime: maxSettle,
            },
          });
        } else {
          gates.push({
            id: key,
            kind: "syntax",
            weight,
            required: true,
            config: { dialect, ...(modelName ? { modelName } : {}) },
          });
        }
      } else {
        gates.push({
          id: key,
          kind: "syntax",
          weight,
          required: false,
          config: { dialect, ...(modelName ? { modelName } : {}) },
        });
      }
    }
  }

  if (gates.length === 0) {
    gates.push({
      id: "syntax",
      kind: "syntax",
      weight: 1.0,
      required: true,
      config: { dialect, ...(modelName ? { modelName } : {}) },
    });
  }

  return {
    schemaVersion: "1.0.0",
    passThreshold: Math.max(0, Math.min(1, passThreshold)),
    requireNoRewardHacking: true,
    gates,
  };
}

function parseModelScriptManifestToEnvSpec(manifestPath: string, dirPath: string): RlvrEnvSpec {
  const rawYaml = fs.readFileSync(manifestPath, "utf8");
  const manifest: ModelScriptManifest = parseModelScriptYaml(rawYaml, manifestPath);

  const id = manifest.name.includes("@") ? manifest.name : `${manifest.name}@${manifest.version}`;
  const derived = deriveFamilyAndVersion(id);

  const rlvrRec: Record<string, unknown> = isRecord(manifest.rlvr)
    ? (manifest.rlvr as unknown as Record<string, unknown>)
    : {};
  const wsRec: Record<string, unknown> = isRecord(manifest.workspace)
    ? (manifest.workspace as unknown as Record<string, unknown>)
    : {};
  const episodeRec = isRecord(rlvrRec["episode"]) ? rlvrRec["episode"] : {};

  const editablePathsRaw: string[] = [];
  for (const candidate of [wsRec["editable"], rlvrRec["editableFiles"], episodeRec["editablePaths"]]) {
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        if (typeof item === "string" && item.trim().length > 0) {
          editablePathsRaw.push(item.replaceAll("\\", "/").replace(/^\.\//, ""));
        }
      }
    }
  }
  const editableSet = new Set(editablePathsRaw);

  const rawPublicList = Array.isArray(wsRec["public"])
    ? wsRec["public"].filter((s): s is string => typeof s === "string")
    : Array.isArray(rlvrRec["publicFiles"])
      ? rlvrRec["publicFiles"].filter((s): s is string => typeof s === "string")
      : manifest.main
        ? [manifest.main]
        : [];
  const rawHiddenList = Array.isArray(wsRec["hidden"])
    ? wsRec["hidden"].filter((s): s is string => typeof s === "string")
    : Array.isArray(rlvrRec["hiddenFiles"])
      ? rlvrRec["hiddenFiles"].filter((s): s is string => typeof s === "string")
      : [];

  const publicFilesRaw = expandManifestFilePatterns(rawPublicList, dirPath, id, editableSet, true);
  const hiddenFiles = expandManifestFilePatterns(rawHiddenList, dirPath, id, new Set(), false);

  if (publicFilesRaw.length === 0) {
    throw new Error(`ModelScript RLVR manifest '${id}' in '${dirPath}' must declare at least one public file.`);
  }

  const procRec = isRecord(rlvrRec["procedural"]) ? rlvrRec["procedural"] : {};
  const publicParams = {
    ...extractProceduralParamDefaults(procRec["publicParams"]),
    ...extractProceduralParamDefaults(procRec["params"], "public"),
  };
  const hiddenParams = {
    ...extractProceduralParamDefaults(procRec["hiddenParams"]),
    ...extractProceduralParamDefaults(procRec["params"], "hidden"),
  };
  const parameters = { ...publicParams, ...hiddenParams };

  const publicFiles = publicFilesRaw.map((f) => ({
    ...f,
    content: interpolatePublicParamPlaceholders(f.content, publicParams),
  }));

  const mainNorm = manifest.main ? manifest.main.replaceAll("\\", "/").replace(/^\.\//, "") : undefined;
  const entryFile =
    editablePathsRaw.find((p) => publicFiles.some((f) => f.path === p)) ??
    (mainNorm && publicFiles.some((f) => f.path === mainNorm) ? mainNorm : undefined) ??
    publicFiles.find((f) => !f.path.toLowerCase().endsWith(".md"))?.path ??
    publicFiles[0]!.path;

  const publicHarnessFile =
    mainNorm && mainNorm !== entryFile && publicFiles.some((f) => f.path === mainNorm) ? mainNorm : undefined;

  let hiddenHarnessFile: string | undefined;
  const rubricRec = isRecord(rlvrRec["rubric"]) ? rlvrRec["rubric"] : undefined;
  if (rubricRec && isRecord(rubricRec["gates"])) {
    const g2 = rubricRec["gates"]["gate2_hidden_simulation_stl"];
    if (isRecord(g2) && typeof g2["harnessFile"] === "string") {
      hiddenHarnessFile = g2["harnessFile"].replaceAll("\\", "/").replace(/^\.\//, "");
    }
  }
  if (!hiddenHarnessFile && hiddenFiles.length > 0) {
    hiddenHarnessFile =
      hiddenFiles.find((f) => f.path.startsWith("harness/"))?.path ??
      hiddenFiles.find((f) => !f.path.startsWith("checks/"))?.path;
  }

  const langDialect = Array.isArray(manifest.languages) ? nonEmptyString(manifest.languages[0]) : undefined;
  const dialect: RlvrDialect =
    langDialect ?? inferDialectFromPath(entryFile) ?? inferDialectFromPath(mainNorm) ?? "modelica";

  const entryContent = publicFiles.find((f) => f.path === entryFile)?.content ?? "";
  const harnessContent =
    (publicHarnessFile ? publicFiles.find((f) => f.path === publicHarnessFile)?.content : undefined) ??
    (hiddenHarnessFile ? hiddenFiles.find((f) => f.path === hiddenHarnessFile)?.content : undefined) ??
    "";
  const modelName =
    dialect.toLowerCase() === "modelica"
      ? (extractFirstModelicaClassName(harnessContent) ?? extractFirstModelicaClassName(entryContent))
      : undefined;

  let prompt = manifest.description ?? `Solve '${entryFile}' (${dialect}) for RLVR environment '${id}'.`;
  const promptPathCandidate =
    nonEmptyString(wsRec["promptPath"]) ?? nonEmptyString(wsRec["prompt"]) ?? nonEmptyString(rlvrRec["promptFile"]);
  if (promptPathCandidate) {
    const normPrompt = promptPathCandidate.replaceAll("\\", "/").replace(/^\.\//, "");
    const existingPublicPrompt = publicFiles.find((f) => f.path === normPrompt)?.content;
    if (existingPublicPrompt !== undefined) {
      prompt = existingPublicPrompt;
    } else if (fs.existsSync(path.join(dirPath, normPrompt))) {
      prompt = resolveDiskFileContent(dirPath, normPrompt, id);
    }
  }

  const seed =
    finiteNumber(procRec["defaultSeed"]) ??
    (Array.isArray(procRec["publicSeedRange"]) ? finiteNumber(procRec["publicSeedRange"][0]) : undefined) ??
    42;

  const sbRec = isRecord(rlvrRec["sandbox"]) ? rlvrRec["sandbox"] : {};
  const memBytes =
    finiteNumber(sbRec["memoryLimitBytes"]) ??
    (finiteNumber(sbRec["memoryLimitMiB"]) !== undefined
      ? finiteNumber(sbRec["memoryLimitMiB"])! * 1024 * 1024
      : undefined);
  const limits = normalizeLimits(
    {
      fuelBudget: sbRec["fuelBudget"],
      memoryLimitBytes: memBytes,
      timeoutMs: sbRec["timeoutMs"],
      maxSteps: sbRec["maxSteps"] ?? episodeRec["maxTurns"],
    },
    episodeRec["maxTurns"],
  );

  let simulation: RlvrSimulationConfig | undefined;
  if (rubricRec && isRecord(rubricRec["gates"])) {
    const g2 = rubricRec["gates"]["gate2_hidden_simulation_stl"];
    if (isRecord(g2)) {
      simulation = normalizeSimulation({
        startTime: 0,
        stopTime: g2["stopTime"],
        step: g2["dt"],
      });
    }
  }

  const rubric = normalizeYamlRubric(rlvrRec["rubric"], id, dialect, modelName, parameters);

  const spec: RlvrEnvSpec = {
    schemaVersion: "1.0.0",
    id,
    family: derived.family,
    version: manifest.version || derived.version,
    title: manifest.name,
    description: manifest.description ?? "",
    dialect,
    seed,
    entryFile,
    parameters,
    publicFiles,
    hiddenFiles,
    prompt,
    rubric,
    limits,
  };
  if (modelName !== undefined) spec.modelName = modelName;
  if (publicHarnessFile !== undefined) spec.publicHarnessFile = publicHarnessFile;
  if (hiddenHarnessFile !== undefined) spec.hiddenHarnessFile = hiddenHarnessFile;
  if (simulation !== undefined) spec.simulation = simulation;

  return spec;
}

/**
 * Loads and validates a single custom RLVR environment bundle from `dirPath`.
 *
 * Supports:
 *   - `env.json` + optional `rubric.json` (or `rubric` embedded inside `env.json`)
 *   - `bundle.json` in `{ env, rubric }` format (from `RlvrRolloutReplaySection.tsx`) or flat `RlvrEnvSpec`
 *   - `modelscript.yaml` RLVR package manifests (e.g. `packages/examples/rlvr-*`)
 */
export function loadRlvrEnvBundleFromDir(dirPath: string): RlvrEnvSpec {
  const resolvedDir = path.resolve(dirPath);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    throw new Error(`RLVR bundle directory does not exist: '${resolvedDir}'.`);
  }

  const envJsonPath = path.join(resolvedDir, "env.json");
  const rubricJsonPath = path.join(resolvedDir, "rubric.json");
  const bundleJsonPath = path.join(resolvedDir, "bundle.json");
  const yamlPath = path.join(resolvedDir, MANIFEST_FILENAME);

  const hasEnvJson = fs.existsSync(envJsonPath) && fs.statSync(envJsonPath).isFile();
  const hasRubricJson = fs.existsSync(rubricJsonPath) && fs.statSync(rubricJsonPath).isFile();
  const hasBundleJson = fs.existsSync(bundleJsonPath) && fs.statSync(bundleJsonPath).isFile();
  const hasModelscriptYaml = fs.existsSync(yamlPath) && fs.statSync(yamlPath).isFile();

  if (hasEnvJson) {
    const rawEnv = readJsonFile(envJsonPath, "env.json");
    const rawRubric = hasRubricJson ? readJsonFile(rubricJsonPath, "rubric.json") : undefined;
    return parseBundleObject(rawEnv, rawRubric, resolvedDir);
  }

  if (hasBundleJson) {
    const rawBundle = readJsonFile(bundleJsonPath, "bundle.json");
    if (isRecord(rawBundle) && "env" in rawBundle && isRecord(rawBundle["env"])) {
      const rawRubric =
        "rubric" in rawBundle && rawBundle["rubric"] !== undefined
          ? rawBundle["rubric"]
          : hasRubricJson
            ? readJsonFile(rubricJsonPath, "rubric.json")
            : undefined;
      return parseBundleObject(rawBundle["env"], rawRubric, resolvedDir);
    }
    const rawRubric = hasRubricJson ? readJsonFile(rubricJsonPath, "rubric.json") : undefined;
    return parseBundleObject(rawBundle, rawRubric, resolvedDir);
  }

  if (hasModelscriptYaml) {
    return parseModelScriptManifestToEnvSpec(yamlPath, resolvedDir);
  }

  throw new Error(
    `RLVR bundle directory '${resolvedDir}' must contain 'env.json', 'bundle.json', or '${MANIFEST_FILENAME}'.`,
  );
}

function hasBundleManifest(dirPath: string): boolean {
  const envJson = path.join(dirPath, "env.json");
  const bundleJson = path.join(dirPath, "bundle.json");
  const yamlManifest = path.join(dirPath, MANIFEST_FILENAME);
  return (
    (fs.existsSync(envJson) && fs.statSync(envJson).isFile()) ||
    (fs.existsSync(bundleJson) && fs.statSync(bundleJson).isFile()) ||
    (fs.existsSync(yamlManifest) && fs.statSync(yamlManifest).isFile())
  );
}

/**
 * Scans `rootDir` itself and its immediate subdirectories for `env.json` / `bundle.json`
 * manifests and returns all loaded `RlvrEnvSpec` bundles in deterministic sorted order.
 */
export function loadRlvrEnvBundlesFromRoot(rootDir: string): RlvrEnvSpec[] {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`RLVR bundle root directory does not exist: '${resolvedRoot}'.`);
  }

  const specs: RlvrEnvSpec[] = [];
  if (hasBundleManifest(resolvedRoot)) {
    specs.push(loadRlvrEnvBundleFromDir(resolvedRoot));
  }

  const entries = fs.readdirSync(resolvedRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const subPath = path.join(resolvedRoot, entry.name);
    if (!fs.existsSync(subPath) || !fs.statSync(subPath).isDirectory()) {
      continue;
    }
    if (hasBundleManifest(subPath)) {
      specs.push(loadRlvrEnvBundleFromDir(subPath));
    }
  }

  return specs;
}

/**
 * Registers a custom `RlvrEnvSpec` in the in-memory RLVR catalog registry.
 */
export function registerCustomRlvrEnv(spec: RlvrEnvSpec): void {
  const validated = validateRlvrEnvSpec(spec);
  customRlvrEnvRegistry.set(validated.id, cloneRlvrEnvSpec(validated));
}

/**
 * Retrieves a deep clone of a registered custom `RlvrEnvSpec` by ID, or `undefined`.
 */
export function getCustomRlvrEnv(id: string): RlvrEnvSpec | undefined {
  const found = customRlvrEnvRegistry.get(id);
  return found ? cloneRlvrEnvSpec(found) : undefined;
}

/**
 * Lists summaries of all registered custom RLVR environments.
 */
export function listCustomRlvrEnvs(): RlvrEnvSummary[] {
  return Array.from(customRlvrEnvRegistry.values()).map((spec) => ({
    id: spec.id,
    family: spec.family,
    version: spec.version,
    title: spec.title,
    description: spec.description,
    dialect: spec.dialect,
  }));
}

/**
 * Removes all registered custom RLVR environments from the in-memory registry.
 */
export function clearCustomRlvrEnvs(): void {
  customRlvrEnvRegistry.clear();
}
