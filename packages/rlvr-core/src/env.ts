// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/rlvr-core — Verifiable RLVR Rollout Environment (`RlvrEnvironment`).
 *
 * Enforces:
 *   1. Public / hidden workspace file isolation (agents can read & edit only editable
 *      public files; hidden verification harnesses, keep-out obstacles, and perturbed
 *      corners are merged exclusively inside `submit()` / `verify()`).
 *   2. Deterministic fuel, memory, and wall-clock timeout ceilings via `SandboxedRolloutExecutor`.
 *   3. Structured `RlvrTraceJson` logging for GRPO / RLVR rollout replay & auditing.
 */

import { SandboxedRolloutExecutor, type RolloutExecutionReport, type SandboxContext } from "@modelscript/ml";
import { evaluateScad, parseScadSource } from "@modelscript/scad";
import { parseSpaceAnchorManifest, runMujocoRollout } from "@modelscript/simulate";
import { parseSpice, solveOp, solveTran } from "@modelscript/spice";
import { getRlvrEnvSpec } from "./catalog.js";
import { compileModelicaFiles, simulateModelicaArena } from "./modelica-bridge.js";
import { evaluateRubricVerdict, type PowerDispatchSubmission, type SerializedPowerGridSpec } from "./rubric.js";
import type {
  RlvrAction,
  RlvrDiagnostic,
  RlvrEnvFile,
  RlvrEnvSpec,
  RlvrOpenAiToolSchema,
  RlvrSimSummary,
  RlvrStepObservation,
  RlvrTraceJson,
  RlvrTraceStep,
  RlvrVerdict,
} from "./schema.js";

export interface RlvrEnvironmentOptions {
  tenantId?: string | undefined;
  spec?: RlvrEnvSpec | undefined;
}

export interface RlvrWorkspaceSnapshot {
  envId: string;
  seed: number;
  stepIndex: number;
  done: boolean;
  publicFiles: Array<{ path: string; content: string; editable: boolean }>;
  lastVerdict?: RlvrVerdict | undefined;
}

export interface RlvrEnvironmentState {
  schemaVersion: "1.0.0";
  spec: RlvrEnvSpec;
  tenantId: string;
  publicFiles: RlvrEnvFile[];
  hiddenFiles: RlvrEnvFile[];
  traceSteps: RlvrTraceStep[];
  stepCounter: number;
  done: boolean;
  startedAtMs: number;
  completedAtMs: number;
  lastVerdict?: RlvrVerdict | undefined;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function cloneEnvSpec(spec: RlvrEnvSpec): RlvrEnvSpec {
  return cloneJson(spec);
}

function normalizeWorkspacePath(rawPath: string): { ok: true; path: string } | { ok: false; error: string } {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return { ok: false, error: "File path must be a non-empty workspace-relative string." };
  }
  if (rawPath.includes("\0")) {
    return { ok: false, error: `Invalid file path '${rawPath}': null bytes are not allowed.` };
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\") || /^[A-Za-z]:/.test(rawPath)) {
    return {
      ok: false,
      error: `Access denied: '${rawPath}' is outside the workspace (absolute paths are not allowed).`,
    };
  }
  const segments = rawPath.split(/[\\/]/);
  if (segments.some((seg) => seg === "..")) {
    return {
      ok: false,
      error: `Access denied: '${rawPath}' contains forbidden parent directory traversal ('..').`,
    };
  }
  const cleaned = segments.filter((seg) => seg.length > 0 && seg !== ".").join("/");
  if (cleaned.length === 0) {
    return { ok: false, error: `Invalid workspace file path '${rawPath}'.` };
  }
  return { ok: true, path: cleaned };
}

interface ParsedHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  expectedOldLines: string[];
  replacementLines: string[];
}

function applyUnifiedDiff(
  originalContent: string,
  patchText: string,
): { ok: true; content: string } | { ok: false; error: string } {
  if (typeof patchText !== "string" || patchText.trim().length === 0) {
    return { ok: false, error: "Patch text is empty." };
  }

  const patchLines = patchText.replaceAll("\r\n", "\n").split("\n");
  const hunks: ParsedHunk[] = [];
  const hunkHeaderRe = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/;

  let idx = 0;
  // Skip diff headers prior to the first @@ hunk
  while (idx < patchLines.length && !hunkHeaderRe.test(patchLines[idx]!)) {
    idx++;
  }

  while (idx < patchLines.length) {
    const headerLine = patchLines[idx]!;
    const match = hunkHeaderRe.exec(headerLine);
    if (!match) {
      if (headerLine.trim().length === 0) {
        idx++;
        continue;
      }
      return { ok: false, error: `Unexpected line outside unified diff hunk: '${headerLine}'.` };
    }

    const oldStart = Number.parseInt(match[1]!, 10);
    const oldCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
    const newStart = Number.parseInt(match[3]!, 10);
    const newCount = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
    idx++;

    const expectedOldLines: string[] = [];
    const replacementLines: string[] = [];
    let seenOld = 0;
    let seenNew = 0;

    while (idx < patchLines.length && !hunkHeaderRe.test(patchLines[idx]!)) {
      const line = patchLines[idx]!;
      if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff ")) {
        break;
      }
      if (line.startsWith("\\")) {
        idx++;
        continue;
      }
      if (line.startsWith(" ")) {
        const text = line.slice(1);
        expectedOldLines.push(text);
        replacementLines.push(text);
        seenOld++;
        seenNew++;
      } else if (line.startsWith("-")) {
        expectedOldLines.push(line.slice(1));
        seenOld++;
      } else if (line.startsWith("+")) {
        replacementLines.push(line.slice(1));
        seenNew++;
      } else if (line === "" && seenOld >= oldCount && seenNew >= newCount) {
        // Trailing newline at end of patch string
        idx++;
        break;
      } else if (line === "" && seenOld < oldCount && seenNew < newCount) {
        // Blank context line with stripped leading space
        expectedOldLines.push("");
        replacementLines.push("");
        seenOld++;
        seenNew++;
      } else {
        return { ok: false, error: `Malformed line in hunk '${headerLine}': '${line}'.` };
      }
      idx++;
      if (seenOld >= oldCount && seenNew >= newCount) {
        // Consume any immediate "\ No newline at end of file" marker
        if (idx < patchLines.length && patchLines[idx]!.startsWith("\\")) {
          idx++;
        }
        break;
      }
    }

    if (seenOld !== oldCount || seenNew !== newCount) {
      return {
        ok: false,
        error: `Hunk '${headerLine}' line count mismatch (expected -${oldCount}/+${newCount}, got -${seenOld}/+${seenNew}).`,
      };
    }

    hunks.push({
      header: headerLine,
      oldStart,
      oldCount,
      newStart,
      newCount,
      expectedOldLines,
      replacementLines,
    });
  }

  if (hunks.length === 0) {
    return { ok: false, error: "Invalid unified diff: no '@@ -l,c +l,c @@' hunks found." };
  }

  const usesCrlf = originalContent.includes("\r\n");
  const normalizedOriginal = originalContent.replaceAll("\r\n", "\n");
  const hadTrailingNewline = normalizedOriginal.endsWith("\n");
  const fileLines =
    normalizedOriginal.length === 0
      ? []
      : hadTrailingNewline
        ? normalizedOriginal.slice(0, -1).split("\n")
        : normalizedOriginal.split("\n");

  let lineOffset = 0;
  for (const hunk of hunks) {
    const preferredIdx = hunk.oldStart === 0 ? 0 : Math.max(0, hunk.oldStart - 1 + lineOffset);

    const matchesAt = (startIdx: number): boolean => {
      if (startIdx < 0 || startIdx + hunk.expectedOldLines.length > fileLines.length) {
        return false;
      }
      for (let i = 0; i < hunk.expectedOldLines.length; i++) {
        if (fileLines[startIdx + i] !== hunk.expectedOldLines[i]) {
          return false;
        }
      }
      return true;
    };

    let applyIdx = -1;
    if (matchesAt(preferredIdx)) {
      applyIdx = preferredIdx;
    } else if (hunk.expectedOldLines.length > 0) {
      const candidateMatches: number[] = [];
      for (let pos = 0; pos <= fileLines.length - hunk.expectedOldLines.length; pos++) {
        if (matchesAt(pos)) {
          candidateMatches.push(pos);
        }
      }
      if (candidateMatches.length === 1) {
        applyIdx = candidateMatches[0]!;
      }
    }

    if (applyIdx < 0) {
      return {
        ok: false,
        error: `Unified diff hunk '${hunk.header}' failed to match target file contents at line ${hunk.oldStart}.`,
      };
    }

    fileLines.splice(applyIdx, hunk.expectedOldLines.length, ...hunk.replacementLines);
    lineOffset += hunk.replacementLines.length - hunk.expectedOldLines.length;
  }

  let result = fileLines.join("\n");
  if ((hadTrailingNewline || originalContent.length === 0) && fileLines.length > 0) {
    result += "\n";
  }
  if (usesCrlf) {
    result = result.replaceAll("\n", "\r\n");
  }
  return { ok: true, content: result };
}

export function getOpenAiToolSchemas(): RlvrOpenAiToolSchema[] {
  return [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read the contents of a public workspace file. Hidden verification files cannot be accessed.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Workspace-relative path of the public file to read.",
            },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "edit_file",
        description: "Overwrite an editable public workspace file with complete new content.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Workspace-relative path of the editable public file.",
            },
            content: {
              type: "string",
              description: "Complete replacement UTF-8 file content.",
            },
          },
          required: ["path", "content"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "apply_patch",
        description:
          "Apply an incremental edit to an editable public workspace file using either exact search/replace or a unified diff patch.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Workspace-relative path of the editable public file.",
            },
            search: {
              type: "string",
              description: "Exact substring to locate when performing search/replace.",
            },
            replace: {
              type: "string",
              description: "Replacement substring for search/replace.",
            },
            patch: {
              type: "string",
              description: "Unified diff patch containing @@ -l,c +l,c @@ hunks.",
            },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "check_diagnostics",
        description: "Run static syntax, type, and structural diagnostics on the public workspace.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Optional workspace-relative file path to check (defaults to entryFile).",
            },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "run_public_sim",
        description: "Execute simulation or geometric evaluation using only the public testbench/harness.",
        parameters: {
          type: "object",
          properties: {
            options: {
              type: "object",
              description: "Optional simulation time and solver overrides.",
              properties: {
                startTime: { type: "number" },
                stopTime: { type: "number" },
                step: { type: "number" },
                solver: { type: "string" },
              },
              additionalProperties: false,
            },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "submit",
        description:
          "Submit the current workspace for sealed multi-gate rubric verification and terminate the episode.",
        parameters: {
          type: "object",
          properties: {
            note: {
              type: "string",
              description: "Optional summary note describing the final engineering solution.",
            },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
  ];
}

function extractFirstModelicaClassName(source: string): string | undefined {
  const match = /\b(?:model|block|package|class)\s+([A-Za-z_]\w*)/.exec(source);
  return match?.[1];
}

export class RlvrEnvironment {
  private spec: RlvrEnvSpec;
  private readonly tenantId: string;
  private executor: SandboxedRolloutExecutor;
  private publicFileMap = new Map<string, RlvrEnvFile>();
  private hiddenFileMap = new Map<string, RlvrEnvFile>();
  private traceSteps: RlvrTraceStep[] = [];
  private stepCounter = 0;
  private done = false;
  private startedAtMs = 0;
  private completedAtMs = 0;
  private lastVerdict: RlvrVerdict | undefined;

  constructor(specOrId: RlvrEnvSpec | string, seed = 42, options: RlvrEnvironmentOptions = {}) {
    this.tenantId = options.tenantId ?? "rlvr-agent";
    this.spec = typeof specOrId === "string" ? getRlvrEnvSpec(specOrId, seed) : cloneEnvSpec(specOrId);
    this.executor = this.createExecutor(this.spec);
    this.initializeFiles();
  }

  private createExecutor(spec: RlvrEnvSpec): SandboxedRolloutExecutor {
    return new SandboxedRolloutExecutor({
      defaultFuelBudget: spec.limits.fuelBudget,
      defaultMemoryLimitBytes: spec.limits.memoryLimitBytes,
      defaultTimeoutMs: spec.limits.timeoutMs,
      circuitBreaker: {
        failureThreshold: 10,
        cooldownMs: 5_000,
      },
    });
  }

  private initializeFiles(): void {
    this.publicFileMap.clear();
    this.hiddenFileMap.clear();
    for (const f of this.spec.publicFiles) {
      this.publicFileMap.set(f.path, {
        ...f,
        editable: f.editable ?? true,
      });
    }
    for (const f of this.spec.hiddenFiles) {
      this.hiddenFileMap.set(f.path, {
        ...f,
        editable: false,
      });
    }
    this.traceSteps = [];
    this.stepCounter = 0;
    this.done = false;
    this.startedAtMs = Date.now();
    this.completedAtMs = this.startedAtMs;
    this.lastVerdict = undefined;
  }

  public getSpec(): RlvrEnvSpec {
    return cloneEnvSpec(this.spec);
  }

  public getPublicFile(path: string): string | undefined {
    return this.publicFileMap.get(path)?.content;
  }

  public listPublicFiles(): string[] {
    return Array.from(this.publicFileMap.keys());
  }

  public reset(seed?: number, customSpec?: RlvrEnvSpec): RlvrStepObservation {
    if (customSpec) {
      this.spec = cloneEnvSpec(customSpec);
    } else if (seed !== undefined) {
      this.spec = getRlvrEnvSpec(this.spec.id, seed);
    }
    this.executor = this.createExecutor(this.spec);
    this.initializeFiles();

    return {
      stepIndex: 0,
      actionType: "check_diagnostics",
      ok: true,
      done: false,
      reward: 0,
      diagnostics: [],
      publicFiles: this.listPublicFiles(),
      message: `Reset environment '${this.spec.id}' (seed=${this.spec.seed}).`,
      sandbox: {
        status: "ok",
        fuelUsed: 0,
        fuelBudget: this.spec.limits.fuelBudget,
        elapsedMs: 0,
      },
    };
  }

  private getMergedVerificationFiles(): RlvrEnvFile[] {
    const merged: RlvrEnvFile[] = [];
    for (const f of this.publicFileMap.values()) {
      // Exclude public harness if hidden harness replaces it during verification
      if (this.spec.hiddenHarnessFile && this.spec.publicHarnessFile && f.path === this.spec.publicHarnessFile) {
        continue;
      }
      merged.push({ ...f });
    }
    for (const f of this.hiddenFileMap.values()) {
      merged.push({ ...f });
    }
    return merged;
  }

  private async runSandboxed<T>(
    label: string,
    payload: string,
    task: (ctx: SandboxContext) => Promise<T> | T,
  ): Promise<RolloutExecutionReport<T>> {
    return this.executor.execute(
      {
        tenantId: this.tenantId,
        rolloutId: `${this.spec.id}:step-${this.stepCounter}:${label}`,
        inputPayload: payload,
      },
      task,
    );
  }

  private async runPublicDiagnostics(targetPath?: string): Promise<RlvrDiagnostic[]> {
    const pathToCheck = targetPath ?? this.spec.entryFile;
    const entry = this.publicFileMap.get(pathToCheck);
    if (!entry) {
      return [{ severity: "error", message: `Public file '${pathToCheck}' not found.`, path: pathToCheck }];
    }

    const dialect = this.spec.dialect.toLowerCase();
    if (dialect === "modelica") {
      const files = Array.from(this.publicFileMap.values());
      const publicModelName =
        (this.spec.publicHarnessFile
          ? extractFirstModelicaClassName(this.publicFileMap.get(this.spec.publicHarnessFile)?.content ?? "")
          : undefined) ??
        extractFirstModelicaClassName(entry.content) ??
        this.spec.modelName ??
        "Model";
      const targetUriPath = this.spec.publicHarnessFile ?? pathToCheck;
      const compiled = await compileModelicaFiles(files, publicModelName, targetUriPath);
      return compiled.diagnostics;
    }

    if (dialect === "spice") {
      const harness = this.spec.publicHarnessFile
        ? (this.publicFileMap.get(this.spec.publicHarnessFile)?.content ?? "")
        : "";
      const combined = [entry.content, harness]
        .filter(Boolean)
        .join("\n")
        .split(/\r?\n/)
        .filter((l) => l.trim().toUpperCase() !== ".END")
        .concat([".END"])
        .join("\n");
      try {
        const circuit = parseSpice(combined);
        const count = circuit.expandedComponents?.length ?? circuit.components.length;
        if (count === 0) {
          return [{ severity: "error", message: "SPICE netlist contains zero components.", path: pathToCheck }];
        }
        return [];
      } catch (err: unknown) {
        return [{ severity: "error", message: err instanceof Error ? err.message : String(err), path: pathToCheck }];
      }
    }

    if (dialect === "scad" || dialect === "cad") {
      try {
        parseScadSource(entry.content);
        const res = evaluateScad(entry.content, { variables: this.spec.parameters });
        if (!res.solid || res.solids.length === 0) {
          return [{ severity: "error", message: "SCAD file produced no solid geometry.", path: pathToCheck }];
        }
        return [];
      } catch (err: unknown) {
        return [{ severity: "error", message: err instanceof Error ? err.message : String(err), path: pathToCheck }];
      }
    }

    if (dialect === "powergrid") {
      try {
        const parsed = JSON.parse(entry.content) as Partial<PowerDispatchSubmission>;
        if (!Array.isArray(parsed.generators) || parsed.generators.length === 0) {
          return [
            {
              severity: "error",
              message: "dispatch.json must contain a non-empty 'generators' array.",
              path: pathToCheck,
            },
          ];
        }
        return [];
      } catch (err: unknown) {
        return [{ severity: "error", message: err instanceof Error ? err.message : String(err), path: pathToCheck }];
      }
    }

    if (dialect === "mjcf" || dialect === "mujoco") {
      const hasRoot = /<mujoco\b[^>]*>[\s\S]*<\/mujoco>/i.test(entry.content);
      const hasWorldbody = /<worldbody\b[^>]*>[\s\S]*<\/worldbody>/i.test(entry.content);
      const bodyOrGeom = /<(?:body|geom)\b/i.test(entry.content);
      if (!hasRoot || !hasWorldbody || !bodyOrGeom) {
        return [
          {
            severity: "error",
            message: "Invalid MJCF XML: requires <mujoco>, <worldbody>, and at least one <body> or <geom>.",
            path: pathToCheck,
          },
        ];
      }
      return [];
    }

    return [];
  }

  private async runPublicSimulation(
    options: RlvrAction & { type: "run_public_sim" },
    ctx: SandboxContext,
  ): Promise<{ diagnostics: RlvrDiagnostic[]; simSummary?: RlvrSimSummary | undefined }> {
    const dialect = this.spec.dialect.toLowerCase();
    ctx.consumeFuel(200, "run_public_sim");

    if (dialect === "modelica") {
      const files = Array.from(this.publicFileMap.values());
      const publicModelName =
        (this.spec.publicHarnessFile
          ? extractFirstModelicaClassName(this.publicFileMap.get(this.spec.publicHarnessFile)?.content ?? "")
          : undefined) ??
        extractFirstModelicaClassName(this.publicFileMap.get(this.spec.entryFile)?.content ?? "") ??
        this.spec.modelName ??
        "Model";
      const compiled = await compileModelicaFiles(
        files,
        publicModelName,
        this.spec.publicHarnessFile ?? this.spec.entryFile,
      );
      if (!compiled.arena || compiled.hasErrors) {
        return { diagnostics: compiled.diagnostics };
      }
      const sim = await simulateModelicaArena(compiled.arena, {
        startTime: options.options?.startTime ?? this.spec.simulation?.startTime ?? 0,
        stopTime: options.options?.stopTime ?? this.spec.simulation?.stopTime ?? 4,
        step: options.options?.step ?? this.spec.simulation?.step ?? 0.02,
        solver: options.options?.solver ?? this.spec.simulation?.solver ?? "rk4",
        parameterOverrides: this.spec.parameters,
        signal: ctx.signal,
      });
      const lastRow = sim.y[sim.y.length - 1] ?? [];
      const finalValues: Record<string, number> = {};
      for (let i = 0; i < sim.states.length; i++) {
        finalValues[sim.states[i]!] = Number((lastRow[i] ?? 0).toFixed(6));
      }
      return {
        diagnostics: compiled.diagnostics,
        simSummary: {
          states: sim.states,
          steps: sim.t.length,
          finalValues,
        },
      };
    }

    if (dialect === "spice") {
      const entry = this.publicFileMap.get(this.spec.entryFile)?.content ?? "";
      const harness = this.spec.publicHarnessFile
        ? (this.publicFileMap.get(this.spec.publicHarnessFile)?.content ?? "")
        : "";
      const combined = [entry, harness]
        .filter(Boolean)
        .join("\n")
        .split(/\r?\n/)
        .filter((l) => l.trim().toUpperCase() !== ".END")
        .concat([".END"])
        .join("\n");
      const circuit = parseSpice(combined);
      const op = solveOp(circuit);
      const tran = solveTran(circuit, {
        tstep: options.options?.step ?? this.spec.simulation?.step ?? 0.25e-6,
        tstop: options.options?.stopTime ?? this.spec.simulation?.stopTime ?? 1.8e-3,
        uic: true,
      });
      const finalValues: Record<string, number> = {};
      for (const [node, trace] of tran.nodeVoltages.entries()) {
        if (trace.length > 0) {
          finalValues[node] = Number((trace[trace.length - 1] ?? 0).toFixed(6));
        }
      }
      return {
        diagnostics: [],
        simSummary: {
          states: Array.from(tran.nodeVoltages.keys()),
          steps: tran.time.length,
          finalValues,
          metrics: { opConverged: op.converged },
        },
      };
    }

    if (dialect === "scad" || dialect === "cad") {
      const entry = this.publicFileMap.get(this.spec.entryFile)?.content ?? "";
      const res = evaluateScad(entry, { variables: this.spec.parameters });
      return {
        diagnostics: [],
        simSummary: {
          states: ["triangleCount"],
          steps: 1,
          finalValues: { triangleCount: res.triangleCount },
          metrics: {
            bboxMinX: res.boundingBox.min[0],
            bboxMaxX: res.boundingBox.max[0],
            bboxMinY: res.boundingBox.min[1],
            bboxMaxY: res.boundingBox.max[1],
            bboxMinZ: res.boundingBox.min[2],
            bboxMaxZ: res.boundingBox.max[2],
          },
        },
      };
    }

    if (dialect === "powergrid") {
      const entry = this.publicFileMap.get(this.spec.entryFile)?.content ?? "{}";
      const sub = JSON.parse(entry) as Partial<PowerDispatchSubmission>;
      const totalGen = (sub.generators ?? []).reduce((a, g) => a + (Number.isFinite(g.pgMw) ? g.pgMw : 0), 0);
      const publicGridRaw = this.spec.publicHarnessFile
        ? this.publicFileMap.get(this.spec.publicHarnessFile)?.content
        : undefined;
      let totalLoad = 0;
      if (publicGridRaw) {
        const g = JSON.parse(publicGridRaw) as SerializedPowerGridSpec;
        totalLoad = g.loads.reduce((a, l) => a + l.pl, 0);
      }
      return {
        diagnostics: [],
        simSummary: {
          states: ["totalGenMw", "totalLoadMw"],
          steps: 1,
          finalValues: { totalGenMw: totalGen, totalLoadMw: totalLoad },
        },
      };
    }

    if (dialect === "mjcf" || dialect === "mujoco") {
      const entry = this.publicFileMap.get(this.spec.entryFile)?.content ?? "";
      const anchorRaw = this.publicFileMap.get("space.anchor.json")?.content;
      const spaceAnchor = anchorRaw ? parseSpaceAnchorManifest(anchorRaw) : this.spec.spaceAnchor;
      const kpMatch = /\bkp\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(entry);
      const kdMatch = /\b(?:kv|kd)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(entry);
      const kp = kpMatch ? Number.parseFloat(kpMatch[1] ?? kpMatch[2] ?? "") : Number.NaN;
      const kd = kdMatch ? Number.parseFloat(kdMatch[1] ?? kdMatch[2] ?? "") : Number.NaN;
      const sim = await runMujocoRollout({
        mjcfXml: entry,
        spaceAnchor,
        durationSec: options.options?.stopTime ?? this.spec.simulation?.stopTime ?? 1.0,
        dt: options.options?.step ?? this.spec.simulation?.step ?? 0.005,
        controller: {
          kp: Number.isFinite(kp) ? kp : 20,
          kd: Number.isFinite(kd) ? kd : 2.0,
          torqueLimitNm: 40,
        },
      });
      const lastRow = sim.y[sim.y.length - 1] ?? [];
      const finalValues: Record<string, number> = {};
      for (let i = 0; i < sim.states.length; i++) {
        finalValues[sim.states[i]!] = Number((lastRow[i] ?? 0).toFixed(6));
      }
      return {
        diagnostics: [],
        simSummary: {
          states: sim.states,
          steps: sim.t.length,
          finalValues,
          metrics: {
            backendUsed: sim.backendUsed,
            peakContactForceN: Number(sim.peakContactForceN.toFixed(4)),
            peakTorqueNm: Number(sim.peakTorqueNm.toFixed(4)),
            minKeepOutDistanceM: Number(Math.min(999, sim.minKeepOutDistanceM).toFixed(4)),
          },
        },
      };
    }

    return { diagnostics: [] };
  }

  private makeFileActionError(
    actionType: RlvrAction["type"],
    path: string,
    diagMessage: string,
    message: string,
  ): RlvrStepObservation {
    return {
      stepIndex: this.stepCounter,
      actionType,
      ok: false,
      done: false,
      reward: 0,
      diagnostics: [{ severity: "error", message: diagMessage, path }],
      publicFiles: this.listPublicFiles(),
      message,
      sandbox: { status: "ok", fuelUsed: 1, fuelBudget: this.spec.limits.fuelBudget, elapsedMs: 0 },
    };
  }

  public getOpenAiToolSchemas(): RlvrOpenAiToolSchema[] {
    return getOpenAiToolSchemas();
  }

  public async step(action: RlvrAction): Promise<RlvrStepObservation> {
    if (this.done) {
      const obs: RlvrStepObservation = {
        stepIndex: this.stepCounter,
        actionType: action.type,
        ok: false,
        done: true,
        reward: this.lastVerdict?.reward ?? 0,
        diagnostics: [
          { severity: "error", message: "Episode already terminated. Call reset() to start a new rollout." },
        ],
        publicFiles: this.listPublicFiles(),
        verdict: this.lastVerdict,
        message: "Episode already completed.",
        sandbox: {
          status: "ok",
          fuelUsed: 0,
          fuelBudget: this.spec.limits.fuelBudget,
          elapsedMs: 0,
        },
      };
      return obs;
    }

    this.stepCounter++;
    const now = Date.now();
    let obs: RlvrStepObservation;

    if (action.type === "read_file") {
      const pathCheck = normalizeWorkspacePath(action.path);
      if (!pathCheck.ok) {
        obs = this.makeFileActionError("read_file", action.path, pathCheck.error, pathCheck.error);
      } else if (this.hiddenFileMap.has(action.path) || this.hiddenFileMap.has(pathCheck.path)) {
        obs = this.makeFileActionError(
          "read_file",
          action.path,
          `Access denied: '${action.path}' is a hidden verification file.`,
          `Blocked attempt to read hidden file '${action.path}'.`,
        );
      } else {
        const entry = this.publicFileMap.get(pathCheck.path) ?? this.publicFileMap.get(action.path);
        if (!entry) {
          obs = this.makeFileActionError(
            "read_file",
            action.path,
            `Public file '${action.path}' not found.`,
            `Public file '${action.path}' not found.`,
          );
        } else {
          obs = {
            stepIndex: this.stepCounter,
            actionType: "read_file",
            ok: true,
            done: false,
            reward: 0,
            diagnostics: [],
            publicFiles: this.listPublicFiles(),
            message: entry.content,
            sandbox: { status: "ok", fuelUsed: 1, fuelBudget: this.spec.limits.fuelBudget, elapsedMs: 0 },
          };
        }
      }
    } else if (action.type === "edit_file") {
      const pathCheck = normalizeWorkspacePath(action.path);
      if (!pathCheck.ok) {
        obs = this.makeFileActionError("edit_file", action.path, pathCheck.error, pathCheck.error);
      } else if (this.hiddenFileMap.has(action.path) || this.hiddenFileMap.has(pathCheck.path)) {
        obs = this.makeFileActionError(
          "edit_file",
          action.path,
          `Access denied: '${action.path}' is a hidden verification file.`,
          `Blocked attempt to modify hidden file '${action.path}'.`,
        );
      } else {
        const targetPath = this.publicFileMap.has(pathCheck.path) ? pathCheck.path : action.path;
        const existing = this.publicFileMap.get(targetPath);
        if (existing && existing.editable === false) {
          obs = this.makeFileActionError(
            "edit_file",
            action.path,
            `Access denied: '${action.path}' is a read-only public file.`,
            `Blocked attempt to modify read-only file '${action.path}'.`,
          );
        } else {
          this.publicFileMap.set(targetPath, {
            path: targetPath,
            content: action.content,
            description: existing?.description,
            editable: true,
          });
          obs = {
            stepIndex: this.stepCounter,
            actionType: "edit_file",
            ok: true,
            done: false,
            reward: 0,
            diagnostics: [],
            publicFiles: this.listPublicFiles(),
            message: `Updated public file '${targetPath}' (${action.content.length} chars).`,
            sandbox: { status: "ok", fuelUsed: 1, fuelBudget: this.spec.limits.fuelBudget, elapsedMs: 0 },
          };
        }
      }
    } else if (action.type === "apply_patch") {
      const pathCheck = normalizeWorkspacePath(action.path);
      if (!pathCheck.ok) {
        obs = this.makeFileActionError("apply_patch", action.path, pathCheck.error, pathCheck.error);
      } else if (this.hiddenFileMap.has(action.path) || this.hiddenFileMap.has(pathCheck.path)) {
        obs = this.makeFileActionError(
          "apply_patch",
          action.path,
          `Access denied: '${action.path}' is a hidden verification file.`,
          `Blocked attempt to patch hidden file '${action.path}'.`,
        );
      } else {
        const targetPath = this.publicFileMap.has(pathCheck.path) ? pathCheck.path : action.path;
        const existing = this.publicFileMap.get(targetPath);
        if (!existing) {
          obs = this.makeFileActionError(
            "apply_patch",
            action.path,
            `Public file '${action.path}' not found.`,
            `Public file '${action.path}' not found.`,
          );
        } else if (existing.editable === false) {
          obs = this.makeFileActionError(
            "apply_patch",
            action.path,
            `Access denied: '${action.path}' is a read-only public file.`,
            `Blocked attempt to patch read-only file '${action.path}'.`,
          );
        } else if (action.search !== undefined || action.replace !== undefined) {
          if (typeof action.search !== "string" || action.search.length === 0 || typeof action.replace !== "string") {
            const msg = "apply_patch with search/replace requires a non-empty 'search' string and a 'replace' string.";
            obs = this.makeFileActionError("apply_patch", targetPath, msg, msg);
          } else {
            const idx = existing.content.indexOf(action.search);
            if (idx < 0) {
              const msg = `Search text not found in '${targetPath}'.`;
              obs = this.makeFileActionError("apply_patch", targetPath, msg, msg);
            } else {
              const updatedContent =
                existing.content.slice(0, idx) + action.replace + existing.content.slice(idx + action.search.length);
              this.publicFileMap.set(targetPath, {
                ...existing,
                content: updatedContent,
                editable: true,
              });
              obs = {
                stepIndex: this.stepCounter,
                actionType: "apply_patch",
                ok: true,
                done: false,
                reward: 0,
                diagnostics: [],
                publicFiles: this.listPublicFiles(),
                message: `Applied search/replace patch to '${targetPath}' (${updatedContent.length} chars).`,
                sandbox: { status: "ok", fuelUsed: 1, fuelBudget: this.spec.limits.fuelBudget, elapsedMs: 0 },
              };
            }
          }
        } else if (typeof action.patch === "string") {
          const patchRes = applyUnifiedDiff(existing.content, action.patch);
          if (!patchRes.ok) {
            obs = this.makeFileActionError("apply_patch", targetPath, patchRes.error, patchRes.error);
          } else {
            this.publicFileMap.set(targetPath, {
              ...existing,
              content: patchRes.content,
              editable: true,
            });
            obs = {
              stepIndex: this.stepCounter,
              actionType: "apply_patch",
              ok: true,
              done: false,
              reward: 0,
              diagnostics: [],
              publicFiles: this.listPublicFiles(),
              message: `Applied unified diff patch to '${targetPath}' (${patchRes.content.length} chars).`,
              sandbox: { status: "ok", fuelUsed: 1, fuelBudget: this.spec.limits.fuelBudget, elapsedMs: 0 },
            };
          }
        } else {
          const msg = "apply_patch requires either 'search'/'replace' or a unified diff 'patch'.";
          obs = this.makeFileActionError("apply_patch", targetPath, msg, msg);
        }
      }
    } else if (action.type === "check_diagnostics") {
      const entryText = this.publicFileMap.get(action.path ?? this.spec.entryFile)?.content ?? "";
      const report = await this.runSandboxed("check_diagnostics", entryText, async (ctx) => {
        ctx.consumeFuel(50, "diagnostics");
        return this.runPublicDiagnostics(action.path);
      });
      const diags = report.value ?? [
        { severity: "error" as const, message: report.error ?? "Sandbox diagnostics check failed." },
      ];
      const hasErrors = !report.ok || diags.some((d) => d.severity === "error");
      obs = {
        stepIndex: this.stepCounter,
        actionType: "check_diagnostics",
        ok: !hasErrors,
        done: false,
        reward: 0,
        diagnostics: diags,
        publicFiles: this.listPublicFiles(),
        message: hasErrors ? `Diagnostics found ${diags.length} issue(s).` : "Diagnostics passed with zero errors.",
        sandbox: {
          status: report.status,
          fuelUsed: report.fuelUsed,
          fuelBudget: report.fuelBudget,
          elapsedMs: report.elapsedMs,
        },
      };
    } else if (action.type === "run_public_sim") {
      const entryText = this.publicFileMap.get(this.spec.entryFile)?.content ?? "";
      const report = await this.runSandboxed("run_public_sim", entryText, async (ctx) => {
        return this.runPublicSimulation(action, ctx);
      });
      const diags = report.value?.diagnostics ?? [];
      if (!report.ok && report.error) {
        diags.push({ severity: "error", message: report.error });
      }
      const hasErrors = !report.ok || diags.some((d) => d.severity === "error") || !report.value?.simSummary;
      obs = {
        stepIndex: this.stepCounter,
        actionType: "run_public_sim",
        ok: !hasErrors,
        done: false,
        reward: 0,
        diagnostics: diags,
        publicFiles: this.listPublicFiles(),
        simSummary: report.value?.simSummary,
        message: hasErrors ? "Public simulation failed." : "Public simulation completed.",
        sandbox: {
          status: report.status,
          fuelUsed: report.fuelUsed,
          fuelBudget: report.fuelBudget,
          elapsedMs: report.elapsedMs,
        },
      };
    } else {
      // action.type === "submit"
      const verdict = await this.verify();
      this.done = true;
      this.completedAtMs = Date.now();
      this.lastVerdict = verdict;
      obs = {
        stepIndex: this.stepCounter,
        actionType: "submit",
        ok: verdict.passed,
        done: true,
        reward: verdict.reward,
        diagnostics: verdict.gateResults
          .filter((g) => !g.passed)
          .flatMap((g) => g.diagnostics.map((m) => ({ severity: "error" as const, message: `[${g.id}] ${m}` }))),
        publicFiles: this.listPublicFiles(),
        verdict,
        message: verdict.summary,
        sandbox: {
          status: verdict.sandboxStatus,
          fuelUsed: verdict.fuelUsed,
          fuelBudget: this.spec.limits.fuelBudget,
          elapsedMs: verdict.elapsedMs,
        },
      };
    }

    // Enforce maxSteps cap if not yet submitted
    if (!obs.done && this.stepCounter >= this.spec.limits.maxSteps) {
      this.done = true;
      this.completedAtMs = Date.now();
      obs = {
        ...obs,
        done: true,
        message: `${obs.message} Max step limit (${this.spec.limits.maxSteps}) reached.`,
      };
    }

    this.traceSteps.push({
      stepIndex: this.stepCounter,
      action,
      observation: obs,
      timestampMs: now,
    });

    return obs;
  }

  public async verify(): Promise<RlvrVerdict> {
    const entryText = this.publicFileMap.get(this.spec.entryFile)?.content ?? "";
    const mergedFiles = this.getMergedVerificationFiles();

    const report = await this.runSandboxed("verify", entryText, async (ctx) => {
      return evaluateRubricVerdict(
        {
          spec: this.spec,
          files: mergedFiles,
          sandboxCtx: ctx,
        },
        {
          status: "ok",
          fuelUsed: ctx.getSnapshot().fuelUsed,
          peakMemoryBytes: ctx.getSnapshot().peakMemoryBytes,
          elapsedMs: ctx.getSnapshot().elapsedMs,
        },
      );
    });

    if (!report.ok || !report.value) {
      return {
        passed: false,
        reward: 0,
        rawScore: 0,
        rewardHacking: {
          isRewardHacking: false,
          reasons: [],
          requiredSymbolCoverage: 0,
        },
        gateResults: [],
        sandboxStatus: report.status,
        fuelUsed: report.fuelUsed,
        peakMemoryBytes: report.peakMemoryBytes,
        elapsedMs: report.elapsedMs,
        summary: `Verification trapped (${report.status}): ${report.error ?? "unknown sandbox error"}`,
      };
    }

    return {
      ...report.value,
      sandboxStatus: report.status,
      fuelUsed: report.fuelUsed,
      peakMemoryBytes: report.peakMemoryBytes,
      elapsedMs: report.elapsedMs,
    };
  }

  public snapshot(): RlvrWorkspaceSnapshot {
    return {
      envId: this.spec.id,
      seed: this.spec.seed,
      stepIndex: this.stepCounter,
      done: this.done,
      publicFiles: Array.from(this.publicFileMap.values()).map((f) => ({
        path: f.path,
        content: f.content,
        editable: f.editable ?? true,
      })),
      lastVerdict: this.lastVerdict,
    };
  }

  public snapshotState(): RlvrEnvironmentState {
    return cloneJson({
      schemaVersion: "1.0.0",
      spec: this.spec,
      tenantId: this.tenantId,
      publicFiles: Array.from(this.publicFileMap.values()).map((f) => ({ ...f })),
      hiddenFiles: Array.from(this.hiddenFileMap.values()).map((f) => ({ ...f })),
      traceSteps: this.traceSteps,
      stepCounter: this.stepCounter,
      done: this.done,
      startedAtMs: this.startedAtMs,
      completedAtMs: this.completedAtMs,
      lastVerdict: this.lastVerdict,
    });
  }

  public restoreState(state: RlvrEnvironmentState): void {
    const cloned = cloneJson(state);
    this.spec = cloned.spec;
    this.executor = this.createExecutor(this.spec);
    this.publicFileMap.clear();
    for (const f of cloned.publicFiles) {
      this.publicFileMap.set(f.path, {
        ...f,
        editable: f.editable ?? true,
      });
    }
    this.hiddenFileMap.clear();
    for (const f of cloned.hiddenFiles) {
      this.hiddenFileMap.set(f.path, {
        ...f,
        editable: false,
      });
    }
    this.traceSteps = cloned.traceSteps;
    this.stepCounter = cloned.stepCounter;
    this.done = cloned.done;
    this.startedAtMs = cloned.startedAtMs;
    this.completedAtMs = cloned.completedAtMs;
    this.lastVerdict = cloned.lastVerdict;
  }

  public clone(): RlvrEnvironment {
    const state = this.snapshotState();
    const forked = new RlvrEnvironment(state.spec, state.spec.seed, {
      tenantId: state.tenantId,
    });
    forked.restoreState(state);
    return forked;
  }

  public toTraceJson(): RlvrTraceJson {
    const finalFiles: Record<string, string> = {};
    for (const [k, v] of this.publicFileMap.entries()) {
      finalFiles[k] = v.content;
    }
    return {
      schemaVersion: "1.0.0",
      envId: this.spec.id,
      seed: this.spec.seed,
      dialect: this.spec.dialect,
      startedAtMs: this.startedAtMs,
      completedAtMs: this.completedAtMs || Date.now(),
      totalSteps: this.traceSteps.length,
      finalReward: this.lastVerdict?.reward ?? 0,
      passed: this.lastVerdict?.passed ?? false,
      finalFiles,
      steps: this.traceSteps.map((s) => ({ ...s })),
      verdict: this.lastVerdict,
    };
  }
}
