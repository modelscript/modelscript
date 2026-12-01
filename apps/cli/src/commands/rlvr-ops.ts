// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Operational RLVR helpers for `msx rlvr`:
 *   - `runRlvrCalibrate`           — Benchmark task calibration, pass@k, and zero-variance filtering
 *   - `generateRlvrTrainingRecipe` — Export veRL / prime-rl / TRL configs wired to `msx rlvr-serve`
 *   - `runRlvrIsolationCheck`      — Probe host isolation capabilities across all 3 RLVR trust tiers
 */

import {
  calibrateTaskDifficulty,
  estimatePassAtK,
  filterZeroVarianceGroups,
  getRlvrReferenceSolution,
  listBenchmarkTasks,
  RlvrEnvironment,
  type RlvrBenchmarkFilter,
  type RlvrBenchmarkSplit,
  type RlvrDialect,
  type RlvrDifficultyTier,
} from "@modelscript/rlvr-core";
import {
  probeIsolationCapabilities,
  RlvrIsolationUnavailableError,
  selectIsolationDriver,
  type RlvrIsolationCapabilities,
  type RlvrIsolationTier,
  type RlvrWorkloadTrust,
} from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// 1. Benchmark Calibration (`msx rlvr calibrate`)
// ---------------------------------------------------------------------------

export interface RlvrCalibrateOptions {
  family?: string | undefined;
  split?: RlvrBenchmarkSplit | undefined;
  dialect?: RlvrDialect | undefined;
  /** Maximum number of matching tasks to evaluate (default: 10; <= 0 evaluates all matching). */
  limit?: number | undefined;
  /** `k` parameter for pass@k estimation (default: 2). */
  k?: number | undefined;
}

export interface RlvrCalibratedTaskReport {
  taskId: string;
  envId: string;
  family: string;
  dialect: RlvrDialect;
  split: RlvrBenchmarkSplit;
  seed: number;
  declaredDifficulty: RlvrDifficultyTier;
  difficulty: RlvrDifficultyTier;
  starter: {
    passed: boolean;
    reward: number;
  };
  reference: {
    passed: boolean;
    reward: number;
  };
  passAt1: number;
  passAtK: number;
  meanReward: number;
  rewardStd: number;
  zeroVariance: boolean;
}

export interface RlvrCalibrationReport {
  schemaVersion: "1.0.0";
  filter: {
    family?: string | undefined;
    split?: RlvrBenchmarkSplit | undefined;
    dialect?: RlvrDialect | undefined;
    limit: number | null;
  };
  totalMatching: number;
  evaluatedCount: number;
  k: number;
  summary: {
    starterPassCount: number;
    referencePassCount: number;
    starterPassAt1: number;
    referencePassAt1: number;
    combinedPassAt1: number;
    meanReward: number;
    zeroVarianceFiltering: {
      totalGroups: number;
      retainedGroups: number;
      droppedGroups: number;
      retainedTaskIds: string[];
      droppedTaskIds: string[];
    };
  };
  tasks: RlvrCalibratedTaskReport[];
  elapsedMs: number;
}

function clampPositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

export async function runRlvrCalibrate(options: RlvrCalibrateOptions = {}): Promise<RlvrCalibrationReport> {
  const startedAt = Date.now();
  const filter: RlvrBenchmarkFilter = {};
  if (options.family) {
    filter.family = options.family;
  }
  if (options.split) {
    filter.split = options.split;
  }
  if (options.dialect) {
    filter.dialect = options.dialect;
  }

  const matching = listBenchmarkTasks(filter);
  const resolvedLimit =
    options.limit === undefined
      ? 10
      : options.limit > 0 && Number.isFinite(options.limit)
        ? Math.floor(options.limit)
        : null;
  const selected = resolvedLimit === null ? matching : matching.slice(0, resolvedLimit);
  const k = clampPositiveInt(options.k, 2);

  const rolloutGroups: Array<{
    taskId: string;
    rewards: [number, number];
    passed: [boolean, boolean];
    starter: { passed: boolean; reward: number };
    reference: { passed: boolean; reward: number };
  }> = [];

  for (const task of selected) {
    const env = new RlvrEnvironment(task.envId, task.seed);
    const starterVerdict = await env.verify();
    const spec = env.getSpec();
    const referenceSource = getRlvrReferenceSolution(task.envId, task.seed);
    await env.step({ type: "edit_file", path: spec.entryFile, content: referenceSource });
    const refObs = await env.step({ type: "submit" });

    const starterPassed = starterVerdict.passed;
    const starterReward = Number(starterVerdict.reward.toFixed(6));
    const refPassed = refObs.verdict?.passed ?? refObs.ok;
    const refReward = Number((refObs.verdict?.reward ?? refObs.reward).toFixed(6));

    rolloutGroups.push({
      taskId: task.taskId,
      rewards: [starterReward, refReward],
      passed: [starterPassed, refPassed],
      starter: { passed: starterPassed, reward: starterReward },
      reference: { passed: refPassed, reward: refReward },
    });
  }

  const calibratedList = calibrateTaskDifficulty(rolloutGroups, k);
  const calibratedById = new Map(calibratedList.map((entry) => [entry.taskId, entry]));

  const retainedGroups = filterZeroVarianceGroups(rolloutGroups);
  const retainedIds = new Set(retainedGroups.map((g) => g.taskId));
  const retainedTaskIds = retainedGroups.map((g) => g.taskId);
  const droppedTaskIds = rolloutGroups.filter((g) => !retainedIds.has(g.taskId)).map((g) => g.taskId);

  let starterPassCount = 0;
  let referencePassCount = 0;
  let rewardSum = 0;
  let rewardCount = 0;

  const tasks: RlvrCalibratedTaskReport[] = selected.map((task, idx) => {
    const group = rolloutGroups[idx]!;
    const calibrated = calibratedById.get(task.taskId)!;
    if (group.starter.passed) starterPassCount++;
    if (group.reference.passed) referencePassCount++;
    rewardSum += group.starter.reward + group.reference.reward;
    rewardCount += 2;

    return {
      taskId: task.taskId,
      envId: task.envId,
      family: task.family,
      dialect: task.dialect,
      split: task.split,
      seed: task.seed,
      declaredDifficulty: task.difficulty,
      difficulty: calibrated.difficulty,
      starter: group.starter,
      reference: group.reference,
      passAt1: calibrated.passAt1,
      passAtK: calibrated.passAtK,
      meanReward: calibrated.meanReward,
      rewardStd: calibrated.rewardStd,
      zeroVariance: !retainedIds.has(task.taskId),
    };
  });

  const nTasks = selected.length;
  const starterPassAt1 = Number(estimatePassAtK(nTasks, starterPassCount, 1).toFixed(6));
  const referencePassAt1 = Number(estimatePassAtK(nTasks, referencePassCount, 1).toFixed(6));
  const combinedPassAt1 = Number(estimatePassAtK(nTasks * 2, starterPassCount + referencePassCount, 1).toFixed(6));
  const meanReward = rewardCount > 0 ? Number((rewardSum / rewardCount).toFixed(6)) : 0;

  return {
    schemaVersion: "1.0.0",
    filter: {
      family: options.family,
      split: options.split,
      dialect: options.dialect,
      limit: resolvedLimit,
    },
    totalMatching: matching.length,
    evaluatedCount: nTasks,
    k,
    summary: {
      starterPassCount,
      referencePassCount,
      starterPassAt1,
      referencePassAt1,
      combinedPassAt1,
      meanReward,
      zeroVarianceFiltering: {
        totalGroups: rolloutGroups.length,
        retainedGroups: retainedTaskIds.length,
        droppedGroups: droppedTaskIds.length,
        retainedTaskIds,
        droppedTaskIds,
      },
    },
    tasks,
    elapsedMs: Date.now() - startedAt,
  };
}

export function formatCalibrationReport(report: RlvrCalibrationReport): string {
  const lines: string[] = [];
  lines.push(
    `RLVR Benchmark Calibration (${report.evaluatedCount}/${report.totalMatching} tasks, k=${report.k}, ${report.elapsedMs}ms)`,
  );
  lines.push(
    `  Starter Pass@1   : ${(report.summary.starterPassAt1 * 100).toFixed(1)}% (${report.summary.starterPassCount}/${report.evaluatedCount})`,
  );
  lines.push(
    `  Reference Pass@1 : ${(report.summary.referencePassAt1 * 100).toFixed(1)}% (${report.summary.referencePassCount}/${report.evaluatedCount})`,
  );
  lines.push(`  Combined Pass@1  : ${(report.summary.combinedPassAt1 * 100).toFixed(1)}%`);
  lines.push(`  Mean Reward      : ${report.summary.meanReward.toFixed(4)}`);
  lines.push(
    `  Zero-Var Filter  : retained ${report.summary.zeroVarianceFiltering.retainedGroups}/${report.summary.zeroVarianceFiltering.totalGroups} groups (dropped ${report.summary.zeroVarianceFiltering.droppedGroups})`,
  );
  for (const t of report.tasks) {
    lines.push(
      `  - ${t.taskId.padEnd(32)} [${t.dialect}/${t.split}] starter=${t.starter.passed ? "PASS" : "FAIL"}(${t.starter.reward.toFixed(3)}) ref=${t.reference.passed ? "PASS" : "FAIL"}(${t.reference.reward.toFixed(3)}) pass@1=${t.passAt1.toFixed(3)} tier=${t.difficulty}${t.zeroVariance ? " [zero-var]" : ""}`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 2. Training Recipe Generator (`msx rlvr export-recipe`)
// ---------------------------------------------------------------------------

export type RlvrRecipeFormat = "verl" | "prime-rl" | "trl";

export interface RlvrTrainingRecipeOptions {
  format: RlvrRecipeFormat;
  envId?: string | undefined;
  modelName?: string | undefined;
  serveUrl?: string | undefined;
  groupSize?: number | undefined;
  maxTurns?: number | undefined;
  outPath?: string | undefined;
}

export interface RlvrTrainingRecipeResult {
  schemaVersion: "1.0.0";
  format: RlvrRecipeFormat;
  language: "yaml" | "toml" | "python";
  suggestedFilename: string;
  envId: string;
  modelName: string;
  serveUrl: string;
  serveCommand: string;
  adapterClass: "VerlAgentLoopAdapter" | "ModelScriptMultiTurnVerifiersEnv" | "TrlMultiTurnRewardAdapter";
  groupSize: number;
  maxTurns: number;
  outPath?: string | undefined;
  content: string;
}

function buildServeCommand(serveUrl: string): string {
  try {
    const parsed = new URL(serveUrl);
    const host = parsed.hostname || "127.0.0.1";
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "8765");
    return `msx rlvr-serve --host ${host} --port ${port}`;
  } catch {
    return "msx rlvr-serve --host 127.0.0.1 --port 8765";
  }
}

function yamlStr(value: string): string {
  return JSON.stringify(value);
}

function tomlStr(value: string): string {
  return JSON.stringify(value);
}

function pyStr(value: string): string {
  return JSON.stringify(value);
}

export function generateRlvrTrainingRecipe(options: RlvrTrainingRecipeOptions): RlvrTrainingRecipeResult {
  const format = options.format;
  if (format !== "verl" && format !== "prime-rl" && format !== "trl") {
    throw new Error(`Unsupported RLVR training recipe format '${String(format)}'. Expected verl | prime-rl | trl.`);
  }

  const envId = options.envId?.trim() || "modelscript/modelica-pid-control@1.0.0";
  const modelName = options.modelName?.trim() || "Qwen/Qwen2.5-Coder-7B-Instruct";
  const serveUrl = (options.serveUrl?.trim() || "http://127.0.0.1:8765").replace(/\/+$/, "");
  const groupSize = clampPositiveInt(options.groupSize, 4);
  const maxTurns = clampPositiveInt(options.maxTurns, 8);
  const serveCommand = buildServeCommand(serveUrl);

  let language: RlvrTrainingRecipeResult["language"];
  let suggestedFilename: string;
  let adapterClass: RlvrTrainingRecipeResult["adapterClass"];
  let content: string;

  if (format === "verl") {
    language = "yaml";
    suggestedFilename = "verl-rlvr.yaml";
    adapterClass = "VerlAgentLoopAdapter";
    content = [
      `# Auto-generated veRL GRPO/DAPO RLVR configuration for ${envId}`,
      `# Start verifier daemon first: ${serveCommand}`,
      "",
      "algorithm:",
      '  adv_estimator: "grpo"',
      "  norm_adv_by_std_in_grpo: false",
      "  use_kl_in_reward: false",
      "  kl_ctrl:",
      "    type: fixed",
      "    kl_coef: 0.02",
      "  filter_groups:",
      "    enable: true",
      "    metric: seq_final_reward",
      "    max_num_gen_batches: 10",
      "",
      "data:",
      "  max_prompt_length: 2048",
      "  max_response_length: 1024",
      "  train_batch_size: 64",
      "  return_raw_chat: true",
      "",
      "actor_rollout_ref:",
      "  model:",
      `    path: ${yamlStr(modelName)}`,
      "    enable_gradient_checkpointing: true",
      "  actor:",
      "    optim:",
      "      lr: 1e-6",
      "    use_kl_loss: true",
      "    kl_loss_coef: 0.02",
      "    kl_loss_type: low_var_kl",
      "    clip_ratio_low: 0.2",
      "    clip_ratio_high: 0.28",
      '    loss_agg_mode: "token-mean"',
      "  rollout:",
      "    name: vllm",
      `    n: ${groupSize}`,
      "    response_length: 1024",
      "    multi_turn:",
      "      enable: true",
      `      max_turns: ${maxTurns}`,
      '      agent_loop_module: "modelscript_rlvr.trainers"',
      '      agent_loop_class: "VerlAgentLoopAdapter"',
      "",
      "reward_model:",
      "  enable: false",
      '  reward_manager: "modelscript_rlvr"',
      "",
      "modelscript_rlvr:",
      `  serve_command: ${yamlStr(serveCommand)}`,
      `  endpoint: ${yamlStr(serveUrl)}`,
      `  env_id: ${yamlStr(envId)}`,
      `  group_size: ${groupSize}`,
      `  max_turns: ${maxTurns}`,
      '  adapter: "modelscript_rlvr.VerlAgentLoopAdapter"',
      '  advantage_variant: "dr_grpo"',
      "",
      "trainer:",
      '  project_name: "modelscript-rlvr"',
      `  experiment_name: ${yamlStr(envId.replace(/[^a-zA-Z0-9._-]+/g, "-"))}`,
      "  total_training_steps: 200",
      "  n_gpus_per_node: 1",
      "  nnodes: 1",
      "",
    ].join("\n");
  } else if (format === "prime-rl") {
    language = "toml";
    suggestedFilename = "prime-rl.toml";
    adapterClass = "ModelScriptMultiTurnVerifiersEnv";
    content = [
      `# Auto-generated prime-rl / verifiers configuration for ${envId}`,
      `# Start verifier daemon first: ${serveCommand}`,
      "",
      `experiment_name = ${tomlStr(envId.replace(/[^a-zA-Z0-9._-]+/g, "-"))}`,
      "max_steps = 200",
      "",
      "[model]",
      `name = ${tomlStr(modelName)}`,
      "seq_len = 2048",
      "",
      "[trainer]",
      'algorithm = "dapo"',
      "learning_rate = 1e-6",
      "kl_coef = 0.02",
      "clip_ratio_low = 0.2",
      "clip_ratio_high = 0.28",
      "filter_zero_variance_groups = true",
      "token_level_loss = true",
      "",
      "[orchestrator]",
      `rollouts_per_example = ${groupSize}`,
      "max_tokens = 1024",
      "batch_size = 64",
      "",
      "[[orchestrator.env]]",
      'id = "ModelScriptMultiTurnVerifiersEnv"',
      'env_cls = "modelscript_rlvr.ModelScriptMultiTurnVerifiersEnv"',
      `env_id = ${tomlStr(envId)}`,
      `endpoint = ${tomlStr(serveUrl)}`,
      `serve_command = ${tomlStr(serveCommand)}`,
      `max_turns = ${maxTurns}`,
      "process_weight = 0.2",
      "terminal_weight = 0.8",
      "",
    ].join("\n");
  } else {
    language = "python";
    suggestedFilename = "train_trl_grpo.py";
    adapterClass = "TrlMultiTurnRewardAdapter";
    content = [
      "# SPDX-License-Identifier: AGPL-3.0-or-later",
      `"""Auto-generated TRL GRPOTrainer RLVR script for ${envId}."""`,
      "",
      `# Start verifier daemon first: ${serveCommand}`,
      "",
      "from __future__ import annotations",
      "",
      "from datasets import Dataset",
      "from transformers import AutoModelForCausalLM, AutoTokenizer",
      "from trl import GRPOConfig, GRPOTrainer",
      "from modelscript_rlvr import TrlMultiTurnRewardAdapter",
      "",
      `ENV_ID = ${pyStr(envId)}`,
      `MODEL_NAME = ${pyStr(modelName)}`,
      `RLVR_SERVE_URL = ${pyStr(serveUrl)}`,
      `GROUP_SIZE = ${groupSize}`,
      `MAX_TURNS = ${maxTurns}`,
      'OUTPUT_DIR = "./outputs/msx-rlvr-trl"',
      "",
      "",
      "def build_prompt_dataset(num_seeds: int = 16) -> Dataset:",
      "    rows = []",
      "    for seed in range(1001, 1001 + num_seeds):",
      "        rows.append(",
      "            {",
      '                "prompt": f"Solve ModelScript RLVR environment {ENV_ID} (seed={seed}, max_turns={MAX_TURNS}).",',
      '                "env_id": ENV_ID,',
      '                "seed": seed,',
      "            }",
      "        )",
      "    return Dataset.from_list(rows)",
      "",
      "",
      "def main() -> None:",
      "    tokenizer = AutoTokenizer.from_pretrained(MODEL_NAME)",
      "    if tokenizer.pad_token is None:",
      "        tokenizer.pad_token = tokenizer.eos_token",
      "    model = AutoModelForCausalLM.from_pretrained(MODEL_NAME)",
      "",
      "    reward_adapter = TrlMultiTurnRewardAdapter(",
      "        ENV_ID,",
      "        endpoint=RLVR_SERVE_URL,",
      "        max_concurrency=GROUP_SIZE,",
      "    )",
      "",
      "    training_args = GRPOConfig(",
      "        output_dir=OUTPUT_DIR,",
      "        learning_rate=1e-6,",
      "        max_steps=200,",
      "        num_generations=GROUP_SIZE,",
      "        max_completion_tokens=1024,",
      "        beta=0.02,",
      '        loss_type="dapo",',
      "        epsilon=0.2,",
      "        epsilon_high=0.28,",
      "        scale_rewards=False,",
      "        logging_steps=1,",
      "    )",
      "",
      "    trainer = GRPOTrainer(",
      "        model=model,",
      "        processing_class=tokenizer,",
      "        reward_funcs=[reward_adapter],",
      "        args=training_args,",
      "        train_dataset=build_prompt_dataset(),",
      "    )",
      "    trainer.train()",
      "    trainer.save_model(OUTPUT_DIR)",
      "",
      "",
      'if __name__ == "__main__":',
      "    main()",
      "",
    ].join("\n");
  }

  let resolvedOutPath: string | undefined;
  if (options.outPath) {
    resolvedOutPath = path.resolve(options.outPath);
    fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true });
    fs.writeFileSync(resolvedOutPath, content, "utf-8");
  }

  return {
    schemaVersion: "1.0.0",
    format,
    language,
    suggestedFilename,
    envId,
    modelName,
    serveUrl,
    serveCommand,
    adapterClass,
    groupSize,
    maxTurns,
    ...(resolvedOutPath !== undefined ? { outPath: resolvedOutPath } : {}),
    content,
  };
}

// ---------------------------------------------------------------------------
// 3. Isolation Readiness Check (`msx rlvr isolation-check`)
// ---------------------------------------------------------------------------

export interface RlvrIsolationCheckOptions {
  timeoutMs?: number | undefined;
  capabilities?: RlvrIsolationCapabilities | undefined;
  failClosed?: boolean | undefined;
}

export interface RlvrIsolationTierCheck {
  trust: RlvrWorkloadTrust;
  ready: boolean;
  failClosed: boolean;
  status: "ready" | "fail_closed_unavailable";
  selectedTier: RlvrIsolationTier | null;
  requiredTier: RlvrIsolationTier | null;
  commandExecutable?: string | undefined;
  allowNetwork?: false | undefined;
  reason: string | null;
  errorName?: string | undefined;
}

export interface RlvrIsolationReadinessReport {
  schemaVersion: "1.0.0";
  capabilities: RlvrIsolationCapabilities;
  allReady: boolean;
  trustedLocalReady: boolean;
  tiers: Record<RlvrWorkloadTrust, RlvrIsolationTierCheck>;
  checks: RlvrIsolationTierCheck[];
  elapsedMs: number;
}

const TRUST_TIERS: readonly RlvrWorkloadTrust[] = ["trusted_local", "untrusted_wasm", "untrusted_native"];

export async function runRlvrIsolationCheck(
  options: RlvrIsolationCheckOptions = {},
): Promise<RlvrIsolationReadinessReport> {
  const startedAt = Date.now();
  const capabilities =
    options.capabilities ??
    (await probeIsolationCapabilities(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined));
  const failClosed = options.failClosed ?? true;

  const checks: RlvrIsolationTierCheck[] = [];
  for (const trust of TRUST_TIERS) {
    let driver: Awaited<ReturnType<typeof selectIsolationDriver>> | undefined;
    try {
      driver = await selectIsolationDriver({ trust, failClosed }, capabilities);
      const spec = driver.buildCommandSpec(driver.tier === "wasi_fuel" ? { modulePath: "probe.wasm" } : undefined);
      checks.push({
        trust,
        ready: true,
        failClosed,
        status: "ready",
        selectedTier: driver.tier,
        requiredTier: driver.tier,
        commandExecutable: spec.executable,
        allowNetwork: spec.allowNetwork,
        reason: null,
      });
    } catch (err: unknown) {
      if (err instanceof RlvrIsolationUnavailableError) {
        checks.push({
          trust,
          ready: false,
          failClosed,
          status: "fail_closed_unavailable",
          selectedTier: null,
          requiredTier: err.tier,
          reason: err.reason,
          errorName: err.name,
        });
      } else {
        checks.push({
          trust,
          ready: false,
          failClosed,
          status: "fail_closed_unavailable",
          selectedTier: null,
          requiredTier: null,
          reason: err instanceof Error ? err.message : String(err),
          errorName: err instanceof Error ? err.name : "Error",
        });
      }
    } finally {
      await driver?.dispose?.();
    }
  }

  const tiers: Record<RlvrWorkloadTrust, RlvrIsolationTierCheck> = {
    trusted_local: checks[0]!,
    untrusted_wasm: checks[1]!,
    untrusted_native: checks[2]!,
  };

  return {
    schemaVersion: "1.0.0",
    capabilities,
    allReady: checks.every((c) => c.ready),
    trustedLocalReady: tiers.trusted_local.ready,
    tiers,
    checks,
    elapsedMs: Date.now() - startedAt,
  };
}

export function formatIsolationReadinessReport(report: RlvrIsolationReadinessReport): string {
  const lines: string[] = [];
  const caps = report.capabilities;
  lines.push(`RLVR Isolation Readiness Check (${report.elapsedMs}ms)`);
  lines.push(
    `  Capabilities: workerThread=${caps.workerThread}, wasmtimeCli=${caps.wasmtimeCli}${caps.wasmtimeVersion ? ` (${caps.wasmtimeVersion})` : ""}, containerRuntime=${caps.containerRuntime ?? "none"}, gvisorAvailable=${caps.gvisorAvailable}`,
  );
  for (const c of report.checks) {
    if (c.ready) {
      lines.push(
        `  [READY] ${c.trust.padEnd(18)} -> tier=${c.selectedTier} (executable=${c.commandExecutable ?? "n/a"}, allowNetwork=${String(c.allowNetwork)})`,
      );
    } else {
      lines.push(
        `  [FAIL-CLOSED] ${c.trust.padEnd(13)} -> required=${c.requiredTier ?? "unknown"} (${c.reason ?? "unavailable"})`,
      );
    }
  }
  return lines.join("\n");
}
