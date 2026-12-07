// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — Browser Private RLVR Verifier Worker.
 *
 * Holds private `hiddenFiles` and perturbation `corners` strictly isolated from
 * the public `harness-worker`. On `verify_submit`, merges `workspaceDiff` with
 * immutable `hiddenFiles` (rejecting any attempt to overwrite hidden paths),
 * executes `createModelScriptRlvrVerifier` across nominal + perturbed corners,
 * and returns `{ slotId, reward, passed, gateResults, cornerResults, diagnostics }`.
 */

import { certifyModalityExample } from "@modelscript/ml";
import { createModelScriptRlvrVerifier, type ModelScriptRlvrVerifierOptions } from "./rlvr-verifier-bridge.js";
import type { RlvrVerifierFn } from "./webgpu-trainer.js";

export interface VerifierPerturbationCorner {
  cornerId: string;
  seedOffset?: number | undefined;
  paramOverrides?: Record<string, number> | undefined;
  weight?: number | undefined;
}

export interface VerifierGateResult {
  gate: string;
  passed: boolean;
  score: number;
}

export interface VerifierCornerResult {
  cornerId: string;
  seed: number;
  reward: number;
  passed: boolean;
  passedGates: number;
  diagnostics: string[];
  paramOverrides?: Record<string, number> | undefined;
}

export interface VerifierSubmitResult {
  slotId: number;
  reward: number;
  passed: boolean;
  gateResults: VerifierGateResult[];
  cornerResults: VerifierCornerResult[];
  diagnostics: string[];
}

export type VerifierCornerEvaluatorFn = (params: {
  cornerId: string;
  mergedFiles: Record<string, string>;
  paramOverrides?: Record<string, number> | undefined;
}) => Promise<{ reward?: number | undefined; passed?: boolean | undefined; diagnostics?: string[] | undefined }>;

export interface RubricEvalRequestInput {
  spec: Record<string, unknown>;
  files: readonly { path: string; content: string; editable?: boolean | undefined }[];
  corner?: { id: string; paramOverrides?: Record<string, number> | undefined } | undefined;
}

export interface RubricEvalVerdict {
  passed: boolean;
  reward: number;
  gateResults?:
    | readonly {
        id?: string | undefined;
        kind?: string | undefined;
        gate?: string | undefined;
        passed: boolean;
        score: number;
        diagnostics?: readonly string[] | undefined;
      }[]
    | undefined;
  cornerResults?:
    | readonly {
        cornerId: string;
        passed: boolean;
        reward: number;
        summary?: string | undefined;
      }[]
    | undefined;
  summary?: string | undefined;
  diagnostics?: readonly string[] | undefined;
}

export type RubricEvaluatorFn = (
  input: RubricEvalRequestInput,
  sandboxMeta: {
    status: "ok" | "timeout" | "fuel_exhausted" | "memory_limit" | "error";
    fuelUsed: number;
    peakMemoryBytes: number;
    elapsedMs: number;
  },
) => Promise<RubricEvalVerdict>;

export interface BrowserVerifierWorkerOptions {
  rubricEvaluator?: RubricEvaluatorFn | undefined;
}

export interface VerifySubmitRequest {
  id: string;
  type: "verify_submit";
  slotId: number;
  envId?: string | undefined;
  seed?: number | undefined;
  prompt?: string | undefined;
  workspaceDiff: Record<string, string>;
  publicFiles?: Record<string, string> | undefined;
  rubricSpec?: Record<string, unknown> | undefined;
}

export type VerifierWorkerRequest =
  | {
      id: string;
      type: "register_episode";
      envId: string;
      dialect?: string | undefined;
      version?: string | undefined;
      seed?: number | undefined;
      prompt?: string | undefined;
      hiddenFiles: Record<string, string>;
      corners?: readonly VerifierPerturbationCorner[] | undefined;
      requiredSymbols?: readonly string[] | undefined;
      verifierOptions?: ModelScriptRlvrVerifierOptions | undefined;
      cornerEvaluator?: VerifierCornerEvaluatorFn | undefined;
      rubricSpec?: Record<string, unknown> | undefined;
    }
  | VerifySubmitRequest
  | {
      id: string;
      type: "clear_episode";
      envId?: string | undefined;
    };

export type VerifierWorkerResult =
  | { registered: true; envId: string; hiddenFileCount: number; cornerCount: number }
  | VerifierSubmitResult
  | { cleared: true; envId?: string | undefined };

export interface VerifierWorkerResponse {
  id: string;
  type: "done" | "error";
  result?: VerifierWorkerResult | undefined;
  error?: string | undefined;
}

export type VerifierWorkerPostMessageFn = (msg: VerifierWorkerResponse) => void;

export type VerifierWorkerMessageHandler = (
  eventOrRequest: VerifierWorkerRequest | { data: VerifierWorkerRequest },
) => Promise<void>;

interface RegisteredEpisodeSpec {
  envId: string;
  dialect: string;
  version: string;
  seed: number;
  prompt: string;
  hiddenFiles: Record<string, string>;
  corners: VerifierPerturbationCorner[];
  verifier: RlvrVerifierFn;
  cornerEvaluator?: VerifierCornerEvaluatorFn | undefined;
  rubricSpec?: Record<string, unknown> | undefined;
}

async function loadDynamicRubricEvaluator(): Promise<RubricEvaluatorFn | null> {
  try {
    const pkgName = "@modelscript/rlvr-core";
    const mod = (await import(pkgName)) as { evaluateRubricVerdict?: RubricEvaluatorFn | undefined };
    return typeof mod.evaluateRubricVerdict === "function" ? mod.evaluateRubricVerdict : null;
  } catch {
    return null;
  }
}

function unwrapVerifierRequest(
  eventOrRequest: VerifierWorkerRequest | { data: VerifierWorkerRequest },
): VerifierWorkerRequest {
  if ("data" in eventOrRequest && eventOrRequest.data && typeof eventOrRequest.data === "object") {
    return eventOrRequest.data;
  }
  return eventOrRequest as VerifierWorkerRequest;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function applyParamOverridesToSource(source: string, paramOverrides: Record<string, number> | undefined): string {
  if (!paramOverrides) return source;
  let updated = source;
  for (const [name, value] of Object.entries(paramOverrides)) {
    const escaped = escapeRegExp(name);
    const declRe = new RegExp(`(\\b(?:parameter\\s+)?(?:Real|Integer|Boolean)\\s+${escaped}\\s*=\\s*)([^;\\n]+)`, "g");
    if (declRe.test(updated)) {
      updated = updated.replace(declRe, `$1${String(value)}`);
    } else {
      const assignRe = new RegExp(`(\\b${escaped}\\s*=\\s*)([-+]?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)`, "g");
      updated = updated.replace(assignRe, `$1${String(value)}`);
    }
  }
  return updated;
}

function applyParamOverridesToFiles(
  files: Record<string, string>,
  paramOverrides: Record<string, number> | undefined,
): Record<string, string> {
  if (!paramOverrides) return files;
  const out: Record<string, string> = {};
  for (const [path, content] of Object.entries(files)) {
    out[path] = applyParamOverridesToSource(content, paramOverrides);
  }
  return out;
}

function combineWorkspaceSource(files: Record<string, string>): string {
  return Object.entries(files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, content]) => `// file: ${path}\n${content}`)
    .join("\n\n");
}

/**
 * Creates a stateful private verifier worker handler that isolates `hiddenFiles`
 * and perturbation `corners` from the public harness worker and runs the 4-gate
 * `createModelScriptRlvrVerifier` across nominal and perturbed corners.
 */
export function createBrowserVerifierWorkerHandler(
  postMessage: VerifierWorkerPostMessageFn,
  options: BrowserVerifierWorkerOptions = {},
): VerifierWorkerMessageHandler {
  const episodes = new Map<string, RegisteredEpisodeSpec>();
  let defaultEnvId: string | null = null;
  let dynamicEvaluatorPromise: Promise<RubricEvaluatorFn | null> | null = null;

  const resolveRubricEvaluator = async (): Promise<RubricEvaluatorFn | null> => {
    if (options.rubricEvaluator) return options.rubricEvaluator;
    if (!dynamicEvaluatorPromise) {
      dynamicEvaluatorPromise = loadDynamicRubricEvaluator();
    }
    return dynamicEvaluatorPromise;
  };

  return async (eventOrRequest: VerifierWorkerRequest | { data: VerifierWorkerRequest }): Promise<void> => {
    const req = unwrapVerifierRequest(eventOrRequest);

    try {
      if (req.type === "register_episode") {
        const dialect = req.dialect ?? "modelica";
        const verifierOptions: ModelScriptRlvrVerifierOptions = {
          dialect,
          ...(req.requiredSymbols !== undefined ? { requiredSymbols: [...req.requiredSymbols] } : {}),
          ...(req.verifierOptions ?? {}),
        };
        const verifier = createModelScriptRlvrVerifier(verifierOptions);
        const hiddenFilesCopy: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.hiddenFiles ?? {})) {
          hiddenFilesCopy[k] = String(v);
        }
        const cornersCopy: VerifierPerturbationCorner[] = (req.corners ?? []).map((c) => ({
          cornerId: c.cornerId,
          ...(c.seedOffset !== undefined ? { seedOffset: c.seedOffset } : {}),
          ...(c.paramOverrides !== undefined ? { paramOverrides: { ...c.paramOverrides } } : {}),
          ...(c.weight !== undefined ? { weight: c.weight } : {}),
        }));

        const spec: RegisteredEpisodeSpec = {
          envId: req.envId,
          dialect,
          version: req.version ?? "1.0.0",
          seed: req.seed ?? 1,
          prompt: req.prompt ?? "",
          hiddenFiles: hiddenFilesCopy,
          corners: cornersCopy,
          verifier,
          ...(req.cornerEvaluator !== undefined ? { cornerEvaluator: req.cornerEvaluator } : {}),
          ...(req.rubricSpec !== undefined ? { rubricSpec: req.rubricSpec } : {}),
        };
        episodes.set(req.envId, spec);
        defaultEnvId = req.envId;

        postMessage({
          id: req.id,
          type: "done",
          result: {
            registered: true,
            envId: req.envId,
            hiddenFileCount: Object.keys(hiddenFilesCopy).length,
            cornerCount: cornersCopy.length,
          },
        });
        return;
      }

      if (req.type === "clear_episode") {
        if (req.envId !== undefined) {
          episodes.delete(req.envId);
          if (defaultEnvId === req.envId) defaultEnvId = null;
        } else {
          episodes.clear();
          defaultEnvId = null;
        }
        postMessage({
          id: req.id,
          type: "done",
          result: { cleared: true, ...(req.envId !== undefined ? { envId: req.envId } : {}) },
        });
        return;
      }

      if (req.type === "verify_submit") {
        const envId = req.envId ?? defaultEnvId ?? "default-env";
        const episode = episodes.get(envId);
        const dialect = episode?.dialect ?? "modelica";
        const version = episode?.version ?? "1.0.0";
        const baseSeed = req.seed ?? episode?.seed ?? 1;
        const prompt = req.prompt ?? episode?.prompt ?? "";
        const hiddenFiles = episode?.hiddenFiles ?? {};
        const verifier = episode?.verifier ?? createModelScriptRlvrVerifier({ dialect });

        const allDiagnostics: string[] = [];
        let hiddenOverwriteAttempted = false;

        // Build merged workspace strictly preventing workspaceDiff from overwriting hiddenFiles
        const mergedBase: Record<string, string> = {};
        if (req.publicFiles) {
          for (const [path, content] of Object.entries(req.publicFiles)) {
            if (Object.prototype.hasOwnProperty.call(hiddenFiles, path)) {
              continue;
            }
            mergedBase[path] = content;
          }
        }
        for (const [path, content] of Object.entries(req.workspaceDiff ?? {})) {
          if (Object.prototype.hasOwnProperty.call(hiddenFiles, path)) {
            hiddenOverwriteAttempted = true;
            allDiagnostics.push(`Security violation: workspaceDiff attempted to overwrite hidden file '${path}'.`);
            continue;
          }
          mergedBase[path] = content;
        }
        for (const [path, content] of Object.entries(hiddenFiles)) {
          mergedBase[path] = content;
        }

        const activeRubricSpec = req.rubricSpec ?? episode?.rubricSpec;
        if (activeRubricSpec !== undefined) {
          const rubricEvaluator = await resolveRubricEvaluator();
          if (rubricEvaluator) {
            const evalFiles = Object.entries(mergedBase)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([path, content]) => ({
                path,
                content,
                editable: !Object.prototype.hasOwnProperty.call(hiddenFiles, path),
              }));
            const startedMs = Date.now();
            const verdict = await rubricEvaluator(
              {
                spec: activeRubricSpec,
                files: evalFiles,
              },
              {
                status: "ok",
                fuelUsed: 0,
                peakMemoryBytes: 0,
                elapsedMs: Math.max(0, Date.now() - startedMs),
              },
            );

            const gateResults: VerifierGateResult[] = (verdict.gateResults ?? []).map((g) => ({
              gate: g.id ?? g.kind ?? g.gate ?? "rubric_gate",
              passed: !hiddenOverwriteAttempted && Boolean(g.passed),
              score: hiddenOverwriteAttempted ? 0 : g.score,
            }));
            const passedGateCount = gateResults.filter((g) => g.passed).length;
            const rubricDiagnostics: string[] = [...allDiagnostics];
            if (verdict.diagnostics) rubricDiagnostics.push(...verdict.diagnostics);
            for (const g of verdict.gateResults ?? []) {
              if (g.diagnostics) rubricDiagnostics.push(...g.diagnostics);
            }
            if (verdict.summary && !verdict.passed) {
              rubricDiagnostics.push(verdict.summary);
            }

            const finalReward = hiddenOverwriteAttempted ? 0 : Number(verdict.reward.toFixed(4));
            const finalPassed = !hiddenOverwriteAttempted && Boolean(verdict.passed);
            const cornerResults: VerifierCornerResult[] =
              verdict.cornerResults && verdict.cornerResults.length > 0
                ? verdict.cornerResults.map((c) => ({
                    cornerId: c.cornerId,
                    seed: baseSeed,
                    reward: hiddenOverwriteAttempted ? 0 : Number(c.reward.toFixed(4)),
                    passed: !hiddenOverwriteAttempted && Boolean(c.passed),
                    passedGates: passedGateCount,
                    diagnostics: c.summary ? [c.summary] : [],
                  }))
                : [
                    {
                      cornerId: "nominal",
                      seed: baseSeed,
                      reward: finalReward,
                      passed: finalPassed,
                      passedGates: passedGateCount,
                      diagnostics: Array.from(new Set(rubricDiagnostics)),
                    },
                  ];

            const submitResult: VerifierSubmitResult = {
              slotId: req.slotId,
              reward: finalReward,
              passed: finalPassed,
              gateResults,
              cornerResults,
              diagnostics: Array.from(new Set(rubricDiagnostics)),
            };
            postMessage({
              id: req.id,
              type: "done",
              result: submitResult,
            });
            return;
          }
        }

        const evalCorners: VerifierPerturbationCorner[] = [
          { cornerId: "nominal", seedOffset: 0, weight: 1.0 },
          ...(episode?.corners ?? []),
        ];

        const cornerResults: VerifierCornerResult[] = [];
        let weightedRewardSum = 0;
        let totalWeight = 0;
        let allCornersPassed = !hiddenOverwriteAttempted;

        // Track 4-gate cert on nominal submission for structured gateResults
        const nominalSource = combineWorkspaceSource(mergedBase);
        const nominalCert = certifyModalityExample({
          source: nominalSource,
          uri: `verifier://${envId}/nominal.${dialect}`,
          dialect,
        });

        for (let i = 0; i < evalCorners.length; i++) {
          const corner = evalCorners[i]!;
          const cornerFiles = applyParamOverridesToFiles(mergedBase, corner.paramOverrides);
          const cornerSource = combineWorkspaceSource(cornerFiles);
          const cornerSeed = baseSeed + (corner.seedOffset ?? i);
          const weight = Math.max(0.01, corner.weight ?? 1.0);

          const res = await verifier(prompt, cornerSource, {
            envId,
            version,
            seed: cornerSeed,
          });

          let cornerReward = res.reward;
          let cornerPassed = !hiddenOverwriteAttempted && res.passedGates === 4 && res.reward > 0;
          const cornerDiags = [...res.diagnostics];

          if (episode?.cornerEvaluator) {
            const custom = await episode.cornerEvaluator({
              cornerId: corner.cornerId,
              mergedFiles: cornerFiles,
              ...(corner.paramOverrides !== undefined ? { paramOverrides: corner.paramOverrides } : {}),
            });
            if (custom.diagnostics) {
              cornerDiags.push(...custom.diagnostics);
            }
            if (custom.passed === false) {
              cornerPassed = false;
              cornerReward = Math.min(cornerReward, custom.reward ?? 0);
            } else if (typeof custom.reward === "number") {
              cornerReward = Number(((cornerReward + custom.reward) * 0.5).toFixed(4));
            }
          }

          if (hiddenOverwriteAttempted) {
            cornerReward = 0;
            cornerPassed = false;
          }

          if (!cornerPassed) {
            allCornersPassed = false;
          }

          weightedRewardSum += cornerReward * weight;
          totalWeight += weight;
          for (const d of cornerDiags) {
            allDiagnostics.push(`[${corner.cornerId}] ${d}`);
          }

          cornerResults.push({
            cornerId: corner.cornerId,
            seed: cornerSeed,
            reward: cornerReward,
            passed: cornerPassed,
            passedGates: res.passedGates,
            diagnostics: cornerDiags,
            ...(corner.paramOverrides !== undefined ? { paramOverrides: corner.paramOverrides } : {}),
          });
        }

        const finalReward = hiddenOverwriteAttempted
          ? 0
          : Number((totalWeight > 0 ? weightedRewardSum / totalWeight : 0).toFixed(4));

        const gateResults: VerifierGateResult[] = [
          {
            gate: "gate1_glr_syntax",
            passed: !hiddenOverwriteAttempted && nominalCert.formalCert.gate1GlrSyntax,
            score: !hiddenOverwriteAttempted && nominalCert.formalCert.gate1GlrSyntax ? 1 : 0,
          },
          {
            gate: "gate2_qudv_units",
            passed: !hiddenOverwriteAttempted && nominalCert.formalCert.gate2QudvUnits,
            score: !hiddenOverwriteAttempted && nominalCert.formalCert.gate2QudvUnits ? 1 : 0,
          },
          {
            gate: "gate3_smt_feasibility",
            passed: !hiddenOverwriteAttempted && nominalCert.formalCert.gate3SmtFeasibility,
            score: !hiddenOverwriteAttempted && nominalCert.formalCert.gate3SmtFeasibility ? 1 : 0,
          },
          {
            gate: "gate4_dae_balance",
            passed: !hiddenOverwriteAttempted && nominalCert.formalCert.gate4DaeBalance,
            score: !hiddenOverwriteAttempted && nominalCert.formalCert.gate4DaeBalance ? 1 : 0,
          },
          {
            gate: "corners_robustness",
            passed: allCornersPassed,
            score: finalReward,
          },
        ];

        const submitResult: VerifierSubmitResult = {
          slotId: req.slotId,
          reward: finalReward,
          passed: allCornersPassed,
          gateResults,
          cornerResults,
          diagnostics: Array.from(new Set(allDiagnostics)),
        };

        postMessage({
          id: req.id,
          type: "done",
          result: submitResult,
        });
        return;
      }

      postMessage({
        id: (req as { id: string }).id,
        type: "error",
        error: `Unsupported verifier worker request type: '${String((req as { type?: unknown }).type)}'.`,
      });
    } catch (err) {
      postMessage({
        id: req.id,
        type: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

// Auto-register when executed inside a browser DedicatedWorkerGlobalScope
const workerGlobal = globalThis as {
  DedicatedWorkerGlobalScope?: unknown;
  postMessage?: ((message: VerifierWorkerResponse) => void) | undefined;
  addEventListener?: ((type: string, listener: (ev: { data: VerifierWorkerRequest }) => void) => void) | undefined;
};

if (
  typeof workerGlobal.DedicatedWorkerGlobalScope === "function" &&
  workerGlobal instanceof (workerGlobal.DedicatedWorkerGlobalScope as new () => object) &&
  typeof workerGlobal.postMessage === "function" &&
  typeof workerGlobal.addEventListener === "function"
) {
  const handleMessage = createBrowserVerifierWorkerHandler((msg) => {
    workerGlobal.postMessage!(msg);
  });
  workerGlobal.addEventListener("message", (ev) => {
    void handleMessage(ev);
  });
}
