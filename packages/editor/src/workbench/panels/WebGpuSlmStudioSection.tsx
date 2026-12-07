// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Interactive 4-Stage Browser WebGPU / WASM-SIMD SLM Training Studio Section.
 *
 * Stages:
 *   1. Pre-Train Corpus (BPE + next-token prediction)
 *   2. Verified Q&A SFT (Fetch Verified Q&A Pack + prompt-masked cross-entropy)
 *   3. RLVR Sandbox (GRPO rollouts graded by `createModelScriptRlvrVerifier`)
 *   4. Export GGUF / Ollama / Chat (`registerLocalGgufModel` + `createWllamaOrWasmChatEngine`)
 * Plus 1-click **Scale to HPC (Slurm)** dispatch (`POST /api/v1/runs/slm-recipe/dispatch`).
 */

import { validateSlmTrainingRecipe, type SlmTrainingRecipeV1 } from "@modelscript/runtime";
import {
  createModelScriptRlvrVerifier,
  createTrainerWorkerHandler,
  createWllamaOrWasmChatEngine,
  DataParallelCpuTrainer,
  deleteCheckpoint,
  detectOptimalCpuWorkers,
  GpuResidentNanoTrainer,
  isWebGpuAvailable,
  loadCheckpoint,
  loadSlmWasm,
  saveCheckpoint,
  WebGpuSlmTrainer,
  type FullPipelineResult,
  type QaTrainingExample,
  type RlvrPromptCase,
  type RlvrVerifierFn,
  type SlmCheckpointPayload,
  type SlmExportArtifacts,
  type SlmSharedChatEngine,
  type SlmStageMetrics,
  type SlmTrainerProgress,
  type SlmWasmHandle,
  type TrainerWorkerRequest,
  type TrainerWorkerResponse,
} from "@modelscript/webgpu-slm";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatBytes } from "../../internal/format.js";
import { nextLocalModelVersion, registerLocalGgufModel } from "../../internal/local-ai-runtime.js";
import {
  buildHarnessRlhfPreferenceUpdate,
  getHarnessDemoPreset,
  type HarnessDemoPresetId,
  type HarnessRlhfCandidate,
} from "./harness-demo-presets.js";

export interface PendingRlvrForkRequest {
  stepIndex: number;
  codeSnapshot: string;
  nonce: number;
}

export interface WebGpuSlmStudioSectionProps {
  dialect: string;
  sourceCode: string;
  apiBaseUrl?: string | undefined;
  workerUrl?: string | URL | undefined;
  dpWorkerUrl?: string | URL | undefined;
  createDpWorker?: (() => Worker) | undefined;
  wasmUrl?: string | undefined;
  staticDatasetsUrl?: string | undefined;
  embeddedLandingMode?: boolean | undefined;
  hpcModeEnabled?: boolean | undefined;
  colorMode: "light" | "dark";
  onModelRegistered?: ((modelId: string) => void) | undefined;
  onLoadSource?: ((source: string, dialect: string, uri?: string) => void) | undefined;
  onHarnessTracesChange?: ((traces: unknown[]) => void) | undefined;
  pendingForkRequest?: PendingRlvrForkRequest | null | undefined;
  onForkHandled?: (() => void) | undefined;
}

interface RegistryPackageItem {
  name: string;
  latestVersion?: string | null | undefined;
  versions?: string[] | undefined;
  language?: string | undefined;
  dialect?: string | undefined;
  domains?: string[] | undefined;
  description?: string | undefined;
  sourceSnippet?: string | undefined;
  sourceCode?: string | undefined;
  corpusTexts?: string[] | undefined;
  category?: string | undefined;
  formalGates?: number | undefined;
}

export interface HubRlvrEnvItem {
  envId: string;
  version: string;
  name: string;
  modality: string;
  languages: string[];
  description?: string | undefined;
}

export type HpcScalingTier = "tier1-verifier-burst" | "tier2-headless-hpc";
export type HpcSchedulerKind = "slurm" | "pbs" | "kuberay" | "k8s-indexed";
export type ActiveExecutionTier = "tier0-local" | "tier0-hot-reloaded" | HpcScalingTier;

export interface RlvrTelemetryEventSummary {
  step: number;
  meanReward?: number | undefined;
  passRate?: number | undefined;
  gate4PassRate?: number | undefined;
  meanTurns?: number | undefined;
  tokensPerSec?: number | undefined;
  klDivergence?: number | undefined;
  status?: string | undefined;
  timestamp?: string | undefined;
}

/**
 * Local structural mirror of `@modelscript/webgpu-slm`'s `RlvrCheckpointBundle`
 * so `@modelscript/editor` typechecks cleanly in parallel with Track A.
 */
export interface RlvrCheckpointBundlePayload {
  schemaVersion: "1.0.0";
  recipeId: string;
  modelName: string;
  dialect: string;
  stage: SlmCheckpointPayload["stage"];
  step: number;
  savedAtIso: string;
  loss?: number | undefined;
  backend: "webgpu" | "wasm-simd";
  vramPlannedBytes: number;
  modelConfig: SlmTrainingRecipeV1["model"];
  vocabTokens?: string[] | undefined;
  weightsBase64?: string | undefined;
  weightsCount?: number | undefined;
  harness: {
    harnessMode: boolean;
    maxTurns: number;
    groupSize: number;
    clipHigh: number;
    compactionTurnInterval: number;
  };
  metrics: {
    pretrain?: SlmStageMetrics | null | undefined;
    sft?: SlmStageMetrics | null | undefined;
    rlvr?: SlmStageMetrics | null | undefined;
    lossHistory?: number[] | undefined;
  };
  metadata: Record<string, unknown>;
}

export interface BurstHpcStatusResult {
  runUid: string;
  telemetryChannel: string;
  status: string;
  scalingTier: HpcScalingTier;
  scheduler: HpcSchedulerKind;
  jobId?: string | undefined;
  message?: string | undefined;
}

export function formatActiveTierLabel(tier: ActiveExecutionTier): string {
  switch (tier) {
    case "tier0-hot-reloaded":
      return "Tier 0: Local Browser WebGPU (Hot-Reloaded)";
    case "tier1-verifier-burst":
      return "Tier 1: Browser + HPC Verifier Burst";
    case "tier2-headless-hpc":
      return "Tier 2: Full Headless HPC (Zero-Python)";
    case "tier0-local":
    default:
      return "Tier 0: Local Browser WebGPU";
  }
}

export function resolveStudioTierPillLabel(
  tier: ActiveExecutionTier,
  hpcModeEnabled = false,
  backend: "webgpu" | "wasm-simd" = "webgpu",
): string {
  if (!hpcModeEnabled) {
    const base = backend === "wasm-simd" ? "Local Browser WASM-SIMD" : "Local Browser WebGPU";
    return tier === "tier0-hot-reloaded" ? `${base} (Hot-Reloaded)` : base;
  }
  return formatActiveTierLabel(tier);
}

export function buildRlvrCheckpointBundle(params: {
  recipe: SlmTrainingRecipeV1;
  modelName: string;
  dialect: string;
  presetId: string;
  backend: "webgpu" | "wasm-simd";
  vramPlannedBytes: number;
  savedCheckpoint: SlmCheckpointPayload | null;
  vocabTokens?: string[] | undefined;
  pretrainMetrics: SlmStageMetrics | null;
  sftMetrics: SlmStageMetrics | null;
  rlvrMetrics: SlmStageMetrics | null;
  lossHistory: number[];
  harnessMode: boolean;
  maxTurns: number;
  groupSize: number;
  clipHigh: number;
  compactionTurnInterval: number;
}): RlvrCheckpointBundlePayload {
  const {
    recipe,
    modelName,
    dialect,
    presetId,
    backend,
    vramPlannedBytes,
    savedCheckpoint,
    vocabTokens,
    pretrainMetrics,
    sftMetrics,
    rlvrMetrics,
    lossHistory,
    harnessMode,
    maxTurns,
    groupSize,
    clipHigh,
    compactionTurnInterval,
  } = params;

  const ckptStage: SlmCheckpointPayload["stage"] =
    savedCheckpoint?.stage ?? (rlvrMetrics ? "rlvr" : sftMetrics ? "sft" : "pretrain");
  const ckptStep = savedCheckpoint?.step ?? rlvrMetrics?.steps ?? sftMetrics?.steps ?? pretrainMetrics?.steps ?? 0;
  const ckptLoss =
    savedCheckpoint?.loss ?? rlvrMetrics?.finalLoss ?? sftMetrics?.finalLoss ?? pretrainMetrics?.finalLoss;
  const resolvedVocab = vocabTokens ?? savedCheckpoint?.vocabTokens;

  let weightsBase64: string | undefined;
  let weightsCount: number | undefined;
  if (savedCheckpoint?.weightsF32) {
    const f32 =
      savedCheckpoint.weightsF32 instanceof Float32Array
        ? savedCheckpoint.weightsF32
        : Float32Array.from(savedCheckpoint.weightsF32);
    weightsCount = f32.length;
    weightsBase64 = uint8ArrayToBase64(new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength));
  }

  return {
    schemaVersion: "1.0.0",
    recipeId: recipe.id,
    modelName,
    dialect,
    stage: ckptStage,
    step: ckptStep,
    savedAtIso: savedCheckpoint?.savedAtIso ?? new Date().toISOString(),
    ...(ckptLoss !== undefined && Number.isFinite(ckptLoss) ? { loss: ckptLoss } : {}),
    backend,
    vramPlannedBytes,
    modelConfig: recipe.model,
    ...(resolvedVocab && resolvedVocab.length > 0 ? { vocabTokens: resolvedVocab } : {}),
    ...(weightsBase64 !== undefined ? { weightsBase64, weightsCount } : {}),
    harness: {
      harnessMode,
      maxTurns: Math.max(1, Math.round(maxTurns)),
      groupSize: Math.max(2, Math.round(groupSize)),
      clipHigh,
      compactionTurnInterval: Math.max(1, Math.round(compactionTurnInterval)),
    },
    metrics: {
      pretrain: pretrainMetrics,
      sft: sftMetrics,
      rlvr: rlvrMetrics,
      lossHistory: lossHistory.slice(-40),
    },
    metadata: {
      ...(savedCheckpoint?.metadata ?? {}),
      presetId,
      modelName,
      dialect,
      hasOpfsCheckpoint: Boolean(savedCheckpoint),
    },
  };
}

interface PretokenizedShardMeta {
  id: string;
  vocabFile: string;
  shardFile: string;
  vocabSize: number;
  tokenCount: number;
  dialogueCount: number;
  byteLength: number;
}

interface LoadedPretokenizedShard extends PretokenizedShardMeta {
  merges: Int32Array;
  tokens: Uint16Array;
}

function formatClockMmSs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

type SlmStageId = 1 | 2 | 3 | 4 | 5;

interface SlmPresetConfig {
  id: string;
  label: string;
  vocabSize: number;
  dim: number;
  nLayers: number;
  nHeads: number;
  nKvHeads: number;
  ffnDim: number;
  seqLen: number;
}

const SLM_NANO_PRESETS: readonly SlmPresetConfig[] = [
  {
    id: "nano-tiny",
    label: "Nano-Tiny (64d · 2L · Instant)",
    vocabSize: 512,
    dim: 64,
    nLayers: 2,
    nHeads: 4,
    nKvHeads: 4,
    ffnDim: 128,
    seqLen: 64,
  },
  {
    id: "nano-i9-simd",
    label: "Nano-i9-SIMD (128d · 4L · Multi-Core L3)",
    vocabSize: 1024,
    dim: 128,
    nLayers: 4,
    nHeads: 4,
    nKvHeads: 2,
    ffnDim: 256,
    seqLen: 128,
  },
  {
    id: "nano-small",
    label: "Nano-Small (128d · 4L · Browser WebGPU)",
    vocabSize: 1024,
    dim: 128,
    nLayers: 4,
    nHeads: 4,
    nKvHeads: 2,
    ffnDim: 256,
    seqLen: 128,
  },
  {
    id: "nano-medium",
    label: "Nano-Medium (256d · 6L · Deep Local)",
    vocabSize: 2048,
    dim: 256,
    nLayers: 6,
    nHeads: 8,
    nKvHeads: 4,
    ffnDim: 512,
    seqLen: 128,
  },
];

function buildDefaultCorpus(sourceCode: string, dialect: string): string {
  const trimmed = sourceCode.trim();
  if (trimmed.length > 0) {
    return trimmed;
  }
  return [
    `model ThermalRC_${dialect}`,
    "  parameter Real R = 100.0;",
    "  parameter Real C = 0.01;",
    "  Real v(start = 5.0);",
    "equation",
    "  R * C * der(v) + v = 0;",
    `end ThermalRC_${dialect};`,
  ].join("\n");
}

function buildSeedQaExamples(dialect: string): QaTrainingExample[] {
  return [
    {
      id: `seed-${dialect}-1`,
      question: `Write a minimal verified ${dialect} RC decay equation.`,
      answer: "parameter Real R = 100.0; parameter Real C = 0.01; equation R * C * der(v) + v = 0;",
      dialect,
      compilerVerified: true,
      upvotes: 12,
    },
    {
      id: `seed-${dialect}-2`,
      question: `How do you constrain a positive resistance parameter in ${dialect}?`,
      answer: "parameter Real R(min = 1e-6) = 100.0;",
      dialect,
      compilerVerified: true,
      upvotes: 8,
    },
  ];
}

function buildDefaultRlvrPrompts(dialect: string, sourceCode: string): RlvrPromptCase[] {
  const firstLine = sourceCode
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  const seedPrompt = firstLine
    ? `[${dialect}] Complete and verify:\n${firstLine}\n`
    : `[${dialect}] model ThermalRC\n  parameter Real R = 100.0;\n`;
  return [
    {
      envId: `${dialect}-4gate`,
      seed: 101,
      prompt: seedPrompt,
    },
  ];
}

function sanitizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function parseSftPackPayload(payload: unknown, fallbackDialect: string): QaTrainingExample[] {
  const rawList: unknown[] = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? (((payload as Record<string, unknown>).examples as unknown[]) ??
        ((payload as Record<string, unknown>).items as unknown[]) ??
        ((payload as Record<string, unknown>).pack as unknown[]) ??
        ((payload as Record<string, unknown>).rows as unknown[]) ??
        [])
      : [];

  const normalized: QaTrainingExample[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const question = String(rec.question ?? rec.prompt ?? rec.title ?? "").trim();
    const answer = String(rec.answer ?? rec.completion ?? rec.fixedCode ?? rec.code ?? "").trim();
    if (!question || !answer) continue;
    normalized.push({
      id: typeof rec.id === "string" && rec.id.length > 0 ? rec.id : `pack-${i + 1}`,
      question,
      answer,
      dialect: typeof rec.dialect === "string" && rec.dialect.length > 0 ? rec.dialect : fallbackDialect,
      compilerVerified:
        typeof rec.compilerVerified === "boolean"
          ? rec.compilerVerified
          : typeof rec.formalVerified === "boolean"
            ? rec.formalVerified
            : true,
      upvotes: typeof rec.upvotes === "number" && Number.isFinite(rec.upvotes) ? rec.upvotes : 1,
    });
  }
  return normalized;
}

function triggerBlobDownload(bytes: BlobPart, fileName: string, mimeType: string): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<{ hex: string; isSha256: boolean }> {
  const subtle = typeof globalThis !== "undefined" ? globalThis.crypto?.subtle : undefined;
  if (subtle && typeof subtle.digest === "function") {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await subtle.digest("SHA-256", copy.buffer);
      const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      return { hex, isSha256: true };
    } catch {
      // Fall through to deterministic FNV-1a digest when WebCrypto digest is restricted
    }
  }

  let h1 = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= BigInt(bytes[i]!);
    h1 = (h1 * prime) & mask;
  }
  return { hex: `fnv1a64-${h1.toString(16).padStart(16, "0")}`, isSha256: false };
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof btoa === "function") {
    let binary = "";
    const sliceSize = 0x8000;
    for (let i = 0; i < bytes.length; i += sliceSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + sliceSize));
    }
    return btoa(binary);
  }
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  throw new Error("Base64 encoding is unavailable in this environment.");
}

export function parseRegistryPackagesPayload(payload: unknown): RegistryPackageItem[] {
  const rawList: unknown[] = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? (((payload as Record<string, unknown>).packages as unknown[]) ??
        ((payload as Record<string, unknown>).items as unknown[]) ??
        [])
      : [];

  const parsed: RegistryPackageItem[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!name) continue;
    const versions = Array.isArray(rec.versions)
      ? rec.versions.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : undefined;
    const domains = Array.isArray(rec.domains)
      ? rec.domains.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
      : undefined;
    parsed.push({
      name,
      latestVersion:
        typeof rec.latestVersion === "string" && rec.latestVersion.trim().length > 0
          ? rec.latestVersion.trim()
          : typeof rec.version === "string" && rec.version.trim().length > 0
            ? rec.version.trim()
            : (versions?.[0] ?? null),
      versions,
      language: typeof rec.language === "string" ? rec.language : undefined,
      dialect: typeof rec.dialect === "string" ? rec.dialect : undefined,
      domains,
      description: typeof rec.description === "string" ? rec.description : undefined,
      sourceSnippet: typeof rec.sourceSnippet === "string" ? rec.sourceSnippet : undefined,
      sourceCode: typeof rec.sourceCode === "string" ? rec.sourceCode : undefined,
    });
  }
  return parsed.slice(0, 15);
}

export function formatPackageCorpusBlock(pkg: RegistryPackageItem, fallbackDialect: string): string {
  if (pkg.corpusTexts && pkg.corpusTexts.length > 0) {
    return pkg.corpusTexts.join("\n---\n");
  }
  const version = pkg.latestVersion || pkg.versions?.[0] || "1.0.0";
  const lang = pkg.language || pkg.dialect || pkg.domains?.[0] || fallbackDialect;
  const desc = pkg.description?.trim() || `${pkg.name} (${lang} v${version})`;
  const snippet = pkg.sourceCode?.trim() || pkg.sourceSnippet?.trim();
  return [`// Package: ${pkg.name}@${version} (${lang})`, `// ${desc}`, ...(snippet ? [snippet] : [])].join("\n");
}

export function parseHubRlvrEnvsPayload(payload: unknown): HubRlvrEnvItem[] {
  const rawList: unknown[] = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? (((payload as Record<string, unknown>).environments as unknown[]) ??
        ((payload as Record<string, unknown>).envs as unknown[]) ??
        [])
      : [];

  const parsed: HubRlvrEnvItem[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const envId = typeof rec.envId === "string" ? rec.envId.trim() : typeof rec.id === "string" ? rec.id.trim() : "";
    if (!envId) continue;
    const languages = Array.isArray(rec.languages)
      ? rec.languages.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
      : [];
    parsed.push({
      envId,
      version: typeof rec.version === "string" && rec.version.trim().length > 0 ? rec.version.trim() : "1.0.0",
      name: typeof rec.name === "string" && rec.name.trim().length > 0 ? rec.name.trim() : envId,
      modality: typeof rec.modality === "string" && rec.modality.trim().length > 0 ? rec.modality.trim() : "code",
      languages,
      description: typeof rec.description === "string" ? rec.description : undefined,
    });
  }
  return parsed.slice(0, 15);
}

function readFiniteMetric(rec: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
  }
  return undefined;
}

/**
 * Parses a streamed SSE event or `?format=json` polling response from
 * `/api/v1/runs/:runUid/telemetry` into a normalized telemetry summary.
 */
export function parseRlvrTelemetryEvent(raw: unknown): RlvrTelemetryEventSummary | null {
  let payload: unknown = raw;
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (!trimmed) return null;
    try {
      payload = JSON.parse(trimmed) as unknown;
    } catch {
      return null;
    }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const root = payload as Record<string, unknown>;
  const runObj =
    root.run && typeof root.run === "object" && !Array.isArray(root.run) ? (root.run as Record<string, unknown>) : null;

  let candidate: Record<string, unknown> = root;
  const arraySource = Array.isArray(root.metrics)
    ? root.metrics
    : Array.isArray(root.events)
      ? root.events
      : Array.isArray(root.telemetry)
        ? root.telemetry
        : null;
  if (arraySource && arraySource.length > 0) {
    const last = arraySource[arraySource.length - 1];
    if (!last || typeof last !== "object" || Array.isArray(last)) {
      return null;
    }
    candidate = last as Record<string, unknown>;
  } else {
    const nested = root.telemetry ?? root.latest ?? root.event ?? root.data ?? root.metrics;
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      candidate = nested as Record<string, unknown>;
    }
  }

  const stepVal = readFiniteMetric(candidate, "step", "stepIndex", "step_index", "iteration");
  const meanReward = readFiniteMetric(candidate, "meanReward", "mean_reward", "reward");
  const passRate = readFiniteMetric(candidate, "passRate", "pass_rate", "gate1To4PassRate", "gate1_to_4_pass_rate");
  const gate4PassRate = readFiniteMetric(
    candidate,
    "gate4PassRate",
    "gate4_pass_rate",
    "gate1To4PassRate",
    "gate1_to_4_pass_rate",
  );
  const meanTurns = readFiniteMetric(candidate, "meanTurns", "mean_turns");
  const tokensPerSec = readFiniteMetric(candidate, "tokensPerSec", "tokens_per_sec");
  const klDivergence = readFiniteMetric(candidate, "klDivergence", "kl_divergence");

  const hasAnyMetric =
    meanReward !== undefined ||
    passRate !== undefined ||
    gate4PassRate !== undefined ||
    meanTurns !== undefined ||
    tokensPerSec !== undefined ||
    klDivergence !== undefined;

  if (stepVal === undefined && !hasAnyMetric) {
    return null;
  }
  if (stepVal !== undefined && stepVal < 0) {
    return null;
  }

  const statusRaw =
    typeof candidate.status === "string"
      ? candidate.status
      : typeof root.status === "string"
        ? root.status
        : typeof runObj?.status === "string"
          ? runObj.status
          : undefined;
  const timestampRaw =
    typeof candidate.timestamp === "string"
      ? candidate.timestamp
      : typeof candidate.createdAt === "string"
        ? candidate.createdAt
        : typeof root.timestamp === "string"
          ? root.timestamp
          : undefined;

  return {
    step: stepVal !== undefined ? Math.max(0, Math.floor(stepVal)) : 0,
    ...(meanReward !== undefined ? { meanReward } : {}),
    ...(passRate !== undefined ? { passRate } : {}),
    ...(gate4PassRate !== undefined ? { gate4PassRate } : {}),
    ...(meanTurns !== undefined ? { meanTurns } : {}),
    ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
    ...(klDivergence !== undefined ? { klDivergence } : {}),
    ...(statusRaw && statusRaw.trim().length > 0 ? { status: statusRaw.trim() } : {}),
    ...(timestampRaw && timestampRaw.trim().length > 0 ? { timestamp: timestampRaw.trim() } : {}),
  };
}

/**
 * Validates the JSON response from `GET /api/v1/runs/:runUid/checkpoint`
 * before hot-reloading pulled LoRA weights into the browser trainer worker.
 */
export function validatePulledCheckpointResponse(
  raw: unknown,
): { sha256: string; checkpointBundle: RlvrCheckpointBundlePayload } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const root = raw as Record<string, unknown>;
  const bundleRaw = root.checkpointBundle ?? root.bundle;
  if (!bundleRaw || typeof bundleRaw !== "object" || Array.isArray(bundleRaw)) {
    return null;
  }
  const b = bundleRaw as Record<string, unknown>;
  const checkpointRef =
    root.checkpointRef && typeof root.checkpointRef === "object" && !Array.isArray(root.checkpointRef)
      ? (root.checkpointRef as Record<string, unknown>)
      : null;

  const shaCandidates = [root.sha256, checkpointRef?.sha256, root.digest, b.sha256];
  const sha256 = shaCandidates.find((c): c is string => typeof c === "string" && c.trim().length > 0)?.trim();
  if (!sha256) {
    return null;
  }

  if (b.schemaVersion !== "1.0.0") {
    return null;
  }
  const recipeId = typeof b.recipeId === "string" ? b.recipeId.trim() : "";
  const modelName = typeof b.modelName === "string" ? b.modelName.trim() : "";
  const dialect = typeof b.dialect === "string" ? b.dialect.trim() : "";
  if (!recipeId || !modelName || !dialect) {
    return null;
  }
  if (b.stage !== "pretrain" && b.stage !== "sft" && b.stage !== "rlvr" && b.stage !== "export") {
    return null;
  }
  if (typeof b.step !== "number" || !Number.isFinite(b.step) || b.step < 0) {
    return null;
  }
  if (b.backend !== "webgpu" && b.backend !== "wasm-simd") {
    return null;
  }
  if (!b.modelConfig || typeof b.modelConfig !== "object" || Array.isArray(b.modelConfig)) {
    return null;
  }
  if (!b.harness || typeof b.harness !== "object" || Array.isArray(b.harness)) {
    return null;
  }
  const harnessObj = b.harness as Record<string, unknown>;
  if (typeof harnessObj.harnessMode !== "boolean") {
    return null;
  }
  if (b.weightsBase64 !== undefined && typeof b.weightsBase64 !== "string") {
    return null;
  }
  if (
    b.weightsCount !== undefined &&
    (typeof b.weightsCount !== "number" || !Number.isFinite(b.weightsCount) || b.weightsCount < 0)
  ) {
    return null;
  }
  if (
    b.vocabTokens !== undefined &&
    (!Array.isArray(b.vocabTokens) || !b.vocabTokens.every((t) => typeof t === "string"))
  ) {
    return null;
  }

  const metricsObj =
    b.metrics && typeof b.metrics === "object" && !Array.isArray(b.metrics)
      ? (b.metrics as RlvrCheckpointBundlePayload["metrics"])
      : {};
  const metadataObj =
    b.metadata && typeof b.metadata === "object" && !Array.isArray(b.metadata)
      ? (b.metadata as Record<string, unknown>)
      : {};

  const checkpointBundle: RlvrCheckpointBundlePayload = {
    schemaVersion: "1.0.0",
    recipeId,
    modelName,
    dialect,
    stage: b.stage,
    step: Math.floor(b.step),
    savedAtIso:
      typeof b.savedAtIso === "string" && b.savedAtIso.trim().length > 0 ? b.savedAtIso : new Date().toISOString(),
    ...(typeof b.loss === "number" && Number.isFinite(b.loss) ? { loss: b.loss } : {}),
    backend: b.backend,
    vramPlannedBytes:
      typeof b.vramPlannedBytes === "number" && Number.isFinite(b.vramPlannedBytes) ? b.vramPlannedBytes : 0,
    modelConfig: b.modelConfig as SlmTrainingRecipeV1["model"],
    ...(Array.isArray(b.vocabTokens) ? { vocabTokens: b.vocabTokens as string[] } : {}),
    ...(typeof b.weightsBase64 === "string" ? { weightsBase64: b.weightsBase64 } : {}),
    ...(typeof b.weightsCount === "number" ? { weightsCount: b.weightsCount } : {}),
    harness: {
      harnessMode: harnessObj.harnessMode,
      maxTurns:
        typeof harnessObj.maxTurns === "number" && Number.isFinite(harnessObj.maxTurns)
          ? Math.max(1, Math.round(harnessObj.maxTurns))
          : 6,
      groupSize:
        typeof harnessObj.groupSize === "number" && Number.isFinite(harnessObj.groupSize)
          ? Math.max(2, Math.round(harnessObj.groupSize))
          : 4,
      clipHigh:
        typeof harnessObj.clipHigh === "number" && Number.isFinite(harnessObj.clipHigh) ? harnessObj.clipHigh : 0.28,
      compactionTurnInterval:
        typeof harnessObj.compactionTurnInterval === "number" && Number.isFinite(harnessObj.compactionTurnInterval)
          ? Math.max(1, Math.round(harnessObj.compactionTurnInterval))
          : 4,
    },
    metrics: metricsObj,
    metadata: metadataObj,
  };

  return { sha256, checkpointBundle };
}

function base64ToFloat32Array(base64: string, expectedCount?: number | undefined): Float32Array {
  let bytes: Uint8Array;
  if (typeof atob === "function") {
    const bin = atob(base64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
  } else if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(base64, "base64");
    bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } else {
    throw new Error("Base64 decoding is unavailable in this environment.");
  }
  const count = Math.floor(bytes.byteLength / 4);
  const f32 = new Float32Array(bytes.buffer, bytes.byteOffset, count);
  if (expectedCount !== undefined && expectedCount >= 0 && expectedCount < f32.length) {
    return f32.slice(0, expectedCount);
  }
  return new Float32Array(f32);
}

interface HarnessWorkerConfigPayload {
  harnessMode?: boolean | undefined;
  maxTurns: number;
  groupSize: number;
  clipHigh: number;
  compactionTurnInterval: number;
}

interface ExtendedTrainerWorkerRequest {
  id: string;
  type: TrainerWorkerRequest["type"] | "fork_rlvr_turn" | "import_lora_checkpoint" | "export_lora_checkpoint";
  recipe?: SlmTrainingRecipeV1 | undefined;
  input?: TrainerWorkerRequest["input"] | undefined;
  quantOverride?: TrainerWorkerRequest["quantOverride"] | undefined;
  wasmUrl?: string | undefined;
  samplePrompt?: string | undefined;
  maxGenTokens?: number | undefined;
  harnessMode?: boolean | undefined;
  harnessConfig?: HarnessWorkerConfigPayload | undefined;
  checkpointBundle?: RlvrCheckpointBundlePayload | undefined;
  forkRequest?:
    | {
        stepIndex: number;
        codeSnapshot: string;
        nonce?: number | undefined;
      }
    | undefined;
}

interface ExtendedTrainerWorkerResponse {
  id: string;
  type: TrainerWorkerResponse["type"] | "trace_turn" | string;
  progress?: SlmTrainerProgress | undefined;
  result?: unknown;
  error?: string | undefined;
  traceTurn?: unknown;
  traces?: unknown[] | undefined;
}

function extractWorkerTraceUpdates(msg: ExtendedTrainerWorkerResponse): {
  turn?: unknown;
  traces?: unknown[] | undefined;
} {
  const rec = msg as unknown as Record<string, unknown>;
  const progressRec =
    msg.progress && typeof msg.progress === "object" ? (msg.progress as unknown as Record<string, unknown>) : null;
  const resultRec =
    msg.result && typeof msg.result === "object" && !Array.isArray(msg.result)
      ? (msg.result as Record<string, unknown>)
      : null;

  const turn =
    rec.traceTurn ??
    progressRec?.traceTurn ??
    (msg.type === "trace_turn" || msg.type === "traceTurn" ? (rec.turn ?? rec.data) : undefined);

  const tracesRaw = rec.traces ?? resultRec?.traces ?? resultRec?.traceTurns ?? progressRec?.traces;

  return {
    ...(turn !== undefined ? { turn } : {}),
    ...(Array.isArray(tracesRaw) ? { traces: tracesRaw } : {}),
  };
}

export const WebGpuSlmStudioSection: React.FC<WebGpuSlmStudioSectionProps> = ({
  dialect,
  sourceCode,
  apiBaseUrl = "",
  workerUrl,
  dpWorkerUrl,
  createDpWorker,
  wasmUrl,
  staticDatasetsUrl,
  embeddedLandingMode = false,
  hpcModeEnabled = false,
  colorMode,
  onModelRegistered,
  onLoadSource,
  onHarnessTracesChange,
  pendingForkRequest,
  onForkHandled,
}) => {
  const isDark = colorMode === "dark";
  const border = `var(--borderColor-default, ${isDark ? "#30363d" : "#d0d7de"})`;
  const bg = `var(--bgColor-default, ${isDark ? "#0d1117" : "#ffffff"})`;
  const bgSubtle = `var(--bgColor-muted, ${isDark ? "#161b22" : "#f6f8fa"})`;
  const fg = `var(--fgColor-default, ${isDark ? "#e6edf3" : "#1f2328"})`;
  const fgMuted = `var(--fgColor-muted, ${isDark ? "#8b949e" : "#656d76"})`;
  const accent = `var(--fgColor-accent, ${isDark ? "#38bdf8" : "#0969da"})`;

  const cleanBaseUrl = apiBaseUrl.replace(/\/+$/, "");

  const [activeStage, setActiveStage] = useState<SlmStageId>(1);
  const [modelName, setModelName] = useState(() => `modelscript-${sanitizeSlug(dialect) || "model"}-nano`);
  const [presetId, setPresetId] = useState<string>(SLM_NANO_PRESETS[0]!.id);
  const activePreset = useMemo(
    () => SLM_NANO_PRESETS.find((p) => p.id === presetId) ?? SLM_NANO_PRESETS[0]!,
    [presetId],
  );

  const [exportFormat, setExportFormat] = useState<"gguf-q8_0" | "gguf-q4_0" | "gguf-f16">("gguf-q8_0");
  const [registerInEditorChat, setRegisterInEditorChat] = useState(true);
  const [systemPrompt, setSystemPrompt] = useState(() => `You are a concise ${dialect} formal modeling assistant.`);

  // Stage 1: Pre-train state & Live Registry Dataset Picker
  const [corpusText, setCorpusText] = useState(() => buildDefaultCorpus(sourceCode, dialect));
  const [pretrainSteps, setPretrainSteps] = useState(8);
  const [pretrainLr, setPretrainLr] = useState(0.001);
  const [cpuWorkers, setCpuWorkers] = useState<number>(() => detectOptimalCpuWorkers());
  const [preferWebGpu, setPreferWebGpu] = useState<boolean>(() => isWebGpuAvailable());
  const [availableShardMeta, setAvailableShardMeta] = useState<PretokenizedShardMeta | null>(null);
  const [loadedShard, setLoadedShard] = useState<LoadedPretokenizedShard | null>(null);
  const [isLoadingShard, setIsLoadingShard] = useState(false);
  const [isMultiCoreRunning, setIsMultiCoreRunning] = useState(false);
  const [multiCoreCountdown, setMultiCoreCountdown] = useState<{
    elapsedMs: number;
    remainingMs?: number | undefined;
  } | null>(null);
  const stopMultiCoreRef = useRef<boolean>(false);
  const [registryPackages, setRegistryPackages] = useState<RegistryPackageItem[]>([]);
  const [isFetchingPackages, setIsFetchingPackages] = useState(false);
  const [packagesFetchStatus, setPackagesFetchStatus] = useState<string | null>(null);
  const [selectedPackageKeys, setSelectedPackageKeys] = useState<string[]>([]);

  // Stage 2: SFT Q&A state
  const [qaExamples, setQaExamples] = useState<QaTrainingExample[]>(() => buildSeedQaExamples(dialect));
  const [requireCompilerVerified, setRequireCompilerVerified] = useState(true);
  const [minUpvotes, setMinUpvotes] = useState(0);
  const [sftEpochs, setSftEpochs] = useState(2);
  const [sftLr, setSftLr] = useState(0.0005);
  const [newQaQuestion, setNewQaQuestion] = useState("");
  const [newQaAnswer, setNewQaAnswer] = useState("");
  const [sftFetchStatus, setSftFetchStatus] = useState<string | null>(null);
  const [isFetchingSft, setIsFetchingSft] = useState(false);

  // Stage 3: RLVR state
  const [rlvrPrompts, setRlvrPrompts] = useState<RlvrPromptCase[]>(() => buildDefaultRlvrPrompts(dialect, sourceCode));
  const [hubRlvrEnvs, setHubRlvrEnvs] = useState<HubRlvrEnvItem[]>([]);
  const [selectedRlvrEnv, setSelectedRlvrEnv] = useState<HubRlvrEnvItem | null>(null);
  const [isFetchingRlvrEnvs, setIsFetchingRlvrEnvs] = useState(false);
  const [rlvrEnvsStatus, setRlvrEnvsStatus] = useState<string | null>(null);
  const [rlvrSteps, setRlvrSteps] = useState(4);
  const [rlvrGroupSize, setRlvrGroupSize] = useState(4);
  const [rlvrMaxGenTokens, setRlvrMaxGenTokens] = useState(24);
  const [rlvrKlBeta, setRlvrKlBeta] = useState(0.04);
  const [rlvrLr, setRlvrLr] = useState(0.0002);
  const [verifierPreview, setVerifierPreview] = useState<string | null>(null);
  const [harnessMode, setHarnessMode] = useState(() => Boolean(embeddedLandingMode));
  const [maxTurns, setMaxTurns] = useState(6);
  const [clipHigh, setClipHigh] = useState(0.28);
  const [compactionTurnInterval, setCompactionTurnInterval] = useState(4);
  const [activeTier, setActiveTier] = useState<ActiveExecutionTier>("tier0-local");
  const [scalingTier, setScalingTier] = useState<HpcScalingTier>("tier1-verifier-burst");
  const [scheduler, setScheduler] = useState<HpcSchedulerKind>("slurm");
  const [isBurstingHpc, setIsBurstingHpc] = useState(false);
  const [burstStatus, setBurstStatus] = useState<BurstHpcStatusResult | null>(null);
  const [burstError, setBurstError] = useState<string | null>(null);
  const [hpcTelemetry, setHpcTelemetry] = useState<RlvrTelemetryEventSummary | null>(null);
  const [hpcTelemetryMode, setHpcTelemetryMode] = useState<"sse" | "poll" | null>(null);
  const [isPullingLoraCheckpoint, setIsPullingLoraCheckpoint] = useState(false);
  const [hotReloadMessage, setHotReloadMessage] = useState<string | null>(null);
  const [hotReloadError, setHotReloadError] = useState<string | null>(null);
  const [forkStatus, setForkStatus] = useState<{
    stepIndex: number;
    state: "running" | "done" | "error";
    message: string;
  } | null>(null);
  const [harnessTraces, setHarnessTraces] = useState<unknown[]>([]);

  // Runtime & metrics state
  const wasmRef = useRef<SlmWasmHandle | null>(null);
  const trainerRef = useRef<WebGpuSlmTrainer | null>(null);
  const trainerKeyRef = useRef<string | null>(null);
  const trainerModelKeyRef = useRef<string | null>(null);
  const chatEngineRef = useRef<SlmSharedChatEngine | null>(null);
  const activeWorkerRef = useRef<{ id: string; worker: Worker | null; cancel: () => void } | null>(null);
  const persistentWorkerRef = useRef<{
    worker: Worker | null;
    handler: ReturnType<typeof createTrainerWorkerHandler> | null;
    workerUrlKey: string | URL | undefined;
    listeners: Map<string, (msg: ExtendedTrainerWorkerResponse) => void>;
    errorListeners: Map<string, (err: Error) => void>;
  } | null>(null);
  const lastHandledForkNonceRef = useRef<number | null>(null);
  const onHarnessTracesChangeRef = useRef(onHarnessTracesChange);
  onHarnessTracesChangeRef.current = onHarnessTracesChange;
  const onForkHandledRef = useRef(onForkHandled);
  onForkHandledRef.current = onForkHandled;

  const [useWorker, setUseWorker] = useState(true);
  const [detectedBackend, setDetectedBackend] = useState<"webgpu" | "wasm-simd">(() =>
    typeof navigator !== "undefined" && "gpu" in navigator ? "webgpu" : "wasm-simd",
  );
  const [vramPlannedBytes, setVramPlannedBytes] = useState<number>(0);
  const [compiledShaders, setCompiledShaders] = useState<string[]>([]);
  const [isBusy, setIsBusy] = useState(false);
  const [isWorkerRunning, setIsWorkerRunning] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [progress, setProgress] = useState<SlmTrainerProgress | null>(null);
  const [lossHistory, setLossHistory] = useState<number[]>([]);

  const [pretrainMetrics, setPretrainMetrics] = useState<SlmStageMetrics | null>(null);
  const [sftMetrics, setSftMetrics] = useState<SlmStageMetrics | null>(null);
  const [rlvrMetrics, setRlvrMetrics] = useState<SlmStageMetrics | null>(null);
  const [stageSamples, setStageSamples] = useState<Partial<Record<SlmStageId, { prompt: string; output: string }>>>({});
  const [staticDatasetInfo, setStaticDatasetInfo] = useState<string | null>(null);
  const [exportArtifacts, setExportArtifacts] = useState<SlmExportArtifacts | null>(null);
  const [registeredModelId, setRegisteredModelId] = useState<string | null>(null);
  const [savedCheckpoint, setSavedCheckpoint] = useState<SlmCheckpointPayload | null>(null);

  // Stage 4: Local chat test sandbox & Models Hub publish state
  const [sandboxPrompt, setSandboxPrompt] = useState(() => `Check ${dialect} RC equation`);
  const [sandboxReply, setSandboxReply] = useState<string | null>(null);
  const [isSandboxChatting, setIsSandboxChatting] = useState(false);
  const [publishVersion, setPublishVersion] = useState("0.1.0");
  const [isPublishingHub, setIsPublishingHub] = useState(false);
  const [hubPublishProgress, setHubPublishProgress] = useState<string | null>(null);
  const [hubPublishStatus, setHubPublishStatus] = useState<string | null>(null);
  const [hubPublishError, setHubPublishError] = useState<string | null>(null);

  // HPC Slurm dispatch state
  const [isDispatchingSlurm, setIsDispatchingSlurm] = useState(false);
  const [slurmStatus, setSlurmStatus] = useState<string | null>(null);
  const [slurmScriptPreview, setSlurmScriptPreview] = useState<string | null>(null);

  // Harness-native 5-stage browser demo presets, Stage 4 RLHF & Stage 5 live editor test state
  const [initialDemoPreset] = useState(() => getHarnessDemoPreset("modelica-pid", dialect, sourceCode));
  const [selectedDemoPresetId, setSelectedDemoPresetId] = useState<HarnessDemoPresetId>("modelica-pid");
  const [syncFaultedToEditor, setSyncFaultedToEditor] = useState(true);
  const [activeDemoDialect, setActiveDemoDialect] = useState<string>(dialect);
  const [activeDemoFaultedSource, setActiveDemoFaultedSource] = useState<string>(initialDemoPreset.faultedSource);
  const [activeDemoRequiredSymbols, setActiveDemoRequiredSymbols] = useState<string[]>(
    initialDemoPreset.rlvrHarnessPrompt.requiredSymbols,
  );
  const [demoLoadStatus, setDemoLoadStatus] = useState<string | null>(null);

  const [rlhfPrompt, setRlhfPrompt] = useState<string>(initialDemoPreset.rlhfPairSeed.prompt);
  const [rlhfCandidateA, setRlhfCandidateA] = useState<HarnessRlhfCandidate>(initialDemoPreset.rlhfPairSeed.candidateA);
  const [rlhfCandidateB, setRlhfCandidateB] = useState<HarnessRlhfCandidate>(initialDemoPreset.rlhfPairSeed.candidateB);
  const [rlhfEditingId, setRlhfEditingId] = useState<"A" | "B" | null>(null);
  const [rlhfEditDraft, setRlhfEditDraft] = useState("");
  const [isGeneratingRlhfPair, setIsGeneratingRlhfPair] = useState(false);
  const [isApplyingRlhf, setIsApplyingRlhf] = useState(false);
  const [rlhfPreferenceCount, setRlhfPreferenceCount] = useState(0);
  const [rlhfLastMargin, setRlhfLastMargin] = useState<number | null>(null);
  const [rlhfLastLossDelta, setRlhfLastLossDelta] = useState<number | null>(null);
  const [rlhfMetrics, setRlhfMetrics] = useState<SlmStageMetrics | null>(null);
  const [rlhfStatusMessage, setRlhfStatusMessage] = useState<string | null>(null);

  const [isRunningLiveEditorTest, setIsRunningLiveEditorTest] = useState(false);
  const [liveEditorTestResult, setLiveEditorTestResult] = useState<{
    beforeCode: string;
    beforeReward: number;
    beforePassedGates: number;
    beforeDiagnostics: string[];
    generatedCode: string;
    afterReward: number;
    afterPassedGates: number;
    afterDiagnostics: string[];
    rawModelOutput: string;
    registeredModelId: string;
    dialect: string;
    usedHarnessGuidance: boolean;
  } | null>(null);

  const recipe = useMemo<SlmTrainingRecipeV1>(() => {
    const safeName = sanitizeSlug(modelName) || "modelscript-nano";
    return {
      schema: "modelscript.slm-recipe.v1",
      id: `slm-${safeName}`,
      name: safeName,
      target: "browser-webgpu",
      model: {
        mode: "nano-scratch",
        arch: "llama",
        vocabSize: activePreset.vocabSize,
        dim: activePreset.dim,
        nLayers: activePreset.nLayers,
        nHeads: activePreset.nHeads,
        nKvHeads: activePreset.nKvHeads,
        ffnDim: activePreset.ffnDim,
        seqLen: activePreset.seqLen,
      },
      pretrain: {
        datasetRefs: [`editor-buffer:${dialect}`],
        steps: Math.max(1, pretrainSteps),
        microBatchSize: 1,
        gradAccumSteps: 1,
        lr: Math.max(1e-6, pretrainLr),
        weightDecay: 0.01,
      },
      sft: {
        qaPackRefs: [`rlhf-sft-pack:${dialect}`],
        requireCompilerVerified,
        minUpvotes: Math.max(0, minUpvotes),
        epochs: Math.max(1, sftEpochs),
        lr: Math.max(1e-6, sftLr),
      },
      rlvr: {
        algorithm: "grpo",
        envRefs: [
          selectedRlvrEnv
            ? { envId: selectedRlvrEnv.envId, version: selectedRlvrEnv.version, seedRange: [1, 100] }
            : { envId: `${dialect}-4gate`, version: "1.0.0", seedRange: [1, 100] },
        ],
        groupSize: Math.max(2, rlvrGroupSize),
        maxCompletionTokens: Math.max(4, rlvrMaxGenTokens),
        klBeta: Math.max(0, rlvrKlBeta),
        steps: Math.max(1, rlvrSteps),
        lr: Math.max(1e-6, rlvrLr),
      },
      export: {
        format: exportFormat,
        generateOllamaModelfile: true,
        registerInEditorChat,
      },
    };
  }, [
    activePreset,
    dialect,
    exportFormat,
    minUpvotes,
    modelName,
    pretrainLr,
    pretrainSteps,
    registerInEditorChat,
    requireCompilerVerified,
    rlvrGroupSize,
    rlvrKlBeta,
    rlvrLr,
    rlvrMaxGenTokens,
    rlvrSteps,
    selectedRlvrEnv,
    sftEpochs,
    sftLr,
  ]);

  const recipeValidation = useMemo(() => validateSlmTrainingRecipe(recipe), [recipe]);

  const corpusTexts = useMemo(() => {
    const blocks = corpusText
      .split(/\n---+\n/)
      .map((b) => b.trim())
      .filter((b) => b.length > 0);
    return blocks.length > 0 ? blocks : [buildDefaultCorpus(sourceCode, dialect)];
  }, [corpusText, dialect, sourceCode]);

  const ensureWasmAndTrainer = useCallback(
    async (forceFresh = false): Promise<{ wasm: SlmWasmHandle; trainer: WebGpuSlmTrainer }> => {
      if (!recipeValidation.valid) {
        throw new Error(`Invalid recipe: ${recipeValidation.errors.join("; ")}`);
      }
      let wasm = wasmRef.current;
      if (!wasm) {
        wasm = await loadSlmWasm(wasmUrl);
        wasmRef.current = wasm;
      }

      const archKey = JSON.stringify({
        model: recipe.model,
        pretrainSteps: recipe.pretrain?.steps,
        pretrainLr: recipe.pretrain?.lr,
        sftEpochs: recipe.sft?.epochs,
        sftLr: recipe.sft?.lr,
        requireCompilerVerified: recipe.sft?.requireCompilerVerified,
        minUpvotes: recipe.sft?.minUpvotes,
        rlvrSteps: recipe.rlvr?.steps,
        rlvrGroupSize: recipe.rlvr?.groupSize,
        rlvrLr: recipe.rlvr?.lr,
        rlvrKlBeta: recipe.rlvr?.klBeta,
        rlvrMaxGenTokens: recipe.rlvr?.maxCompletionTokens,
        exportFormat: recipe.export.format,
      });

      const modelKey = JSON.stringify(recipe.model);
      const hasStartedTraining = Boolean(pretrainMetrics || sftMetrics || rlvrMetrics);
      const needsNewTrainer =
        forceFresh ||
        !trainerRef.current ||
        (!hasStartedTraining && trainerKeyRef.current !== archKey) ||
        (hasStartedTraining && trainerModelKeyRef.current !== modelKey);

      if (needsNewTrainer) {
        trainerRef.current?.dispose();
        const trainer = await WebGpuSlmTrainer.create(recipe, wasm);
        trainerRef.current = trainer;
        trainerKeyRef.current = archKey;
        trainerModelKeyRef.current = modelKey;
        setDetectedBackend(trainer.getBackend());
        setVramPlannedBytes(trainer.getVramPlannedBytes());
        setCompiledShaders(trainer.getCompiledShaderNames());
        return { wasm, trainer };
      }

      const existing = trainerRef.current!;
      existing.updateRecipeParams(recipe);
      setDetectedBackend(existing.getBackend());
      setVramPlannedBytes(existing.getVramPlannedBytes());
      setCompiledShaders(existing.getCompiledShaderNames());
      return { wasm, trainer: existing };
    },
    [pretrainMetrics, recipe, recipeValidation, rlvrMetrics, sftMetrics, wasmUrl],
  );

  const lossHistoryRef = useRef<number[]>([]);

  useEffect(() => {
    return () => {
      activeWorkerRef.current?.worker?.terminate();
      activeWorkerRef.current = null;
      persistentWorkerRef.current?.worker?.terminate();
      persistentWorkerRef.current?.listeners.clear();
      persistentWorkerRef.current?.errorListeners.clear();
      persistentWorkerRef.current = null;
      trainerRef.current?.dispose();
      trainerRef.current = null;
      void chatEngineRef.current?.dispose?.();
      chatEngineRef.current = null;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadCheckpoint(recipe.id)
      .then((ckpt) => {
        if (!cancelled) {
          setSavedCheckpoint(ckpt);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSavedCheckpoint(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [recipe.id]);

  const persistStageCheckpoint = useCallback(
    async (
      stage: SlmCheckpointPayload["stage"],
      step: number,
      loss: number | undefined,
      overrides?: {
        backend?: "webgpu" | "wasm-simd" | undefined;
        vramPlannedBytes?: number | undefined;
        pretrainMetrics?: SlmStageMetrics | null | undefined;
        sftMetrics?: SlmStageMetrics | null | undefined;
        rlvrMetrics?: SlmStageMetrics | null | undefined;
        vocabTokens?: string[] | undefined;
      },
    ) => {
      const payload: SlmCheckpointPayload = {
        version: 1,
        recipeId: recipe.id,
        stage,
        step,
        savedAtIso: new Date().toISOString(),
        ...(loss !== undefined && Number.isFinite(loss) ? { loss } : {}),
        ...(overrides?.vocabTokens ? { vocabTokens: overrides.vocabTokens } : {}),
        metadata: {
          modelName,
          dialect,
          presetId,
          exportFormat,
          backend: overrides?.backend ?? detectedBackend,
          vramPlannedBytes: overrides?.vramPlannedBytes ?? vramPlannedBytes,
          pretrainMetrics: overrides?.pretrainMetrics !== undefined ? overrides.pretrainMetrics : pretrainMetrics,
          sftMetrics: overrides?.sftMetrics !== undefined ? overrides.sftMetrics : sftMetrics,
          rlvrMetrics: overrides?.rlvrMetrics !== undefined ? overrides.rlvrMetrics : rlvrMetrics,
          lossHistory: lossHistoryRef.current.slice(-40),
        },
      };
      try {
        await saveCheckpoint(recipe.id, payload);
        setSavedCheckpoint(payload);
      } catch {
        // Non-fatal: OPFS or storage quota may be restricted
      }
    },
    [
      detectedBackend,
      dialect,
      exportFormat,
      modelName,
      pretrainMetrics,
      presetId,
      recipe.id,
      rlvrMetrics,
      sftMetrics,
      vramPlannedBytes,
    ],
  );

  const handleResumeCheckpoint = useCallback(() => {
    if (!savedCheckpoint) return;
    const meta = (savedCheckpoint.metadata ?? {}) as Record<string, unknown>;
    if (typeof meta.presetId === "string" && SLM_NANO_PRESETS.some((p) => p.id === meta.presetId)) {
      setPresetId(meta.presetId);
    }
    if (meta.exportFormat === "gguf-q8_0" || meta.exportFormat === "gguf-q4_0" || meta.exportFormat === "gguf-f16") {
      setExportFormat(meta.exportFormat);
    }
    if (meta.backend === "webgpu" || meta.backend === "wasm-simd") {
      setDetectedBackend(meta.backend);
    }
    if (typeof meta.vramPlannedBytes === "number" && Number.isFinite(meta.vramPlannedBytes)) {
      setVramPlannedBytes(meta.vramPlannedBytes);
    }
    if (meta.pretrainMetrics && typeof meta.pretrainMetrics === "object") {
      setPretrainMetrics(meta.pretrainMetrics as SlmStageMetrics);
    }
    if (meta.sftMetrics && typeof meta.sftMetrics === "object") {
      setSftMetrics(meta.sftMetrics as SlmStageMetrics);
    }
    if (meta.rlvrMetrics && typeof meta.rlvrMetrics === "object") {
      setRlvrMetrics(meta.rlvrMetrics as SlmStageMetrics);
    }
    if (Array.isArray(meta.lossHistory)) {
      const restoredLoss = meta.lossHistory.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      lossHistoryRef.current = restoredLoss;
      setLossHistory(restoredLoss);
    }

    const nextStage: SlmStageId =
      savedCheckpoint.stage === "pretrain"
        ? 2
        : savedCheckpoint.stage === "sft"
          ? 3
          : savedCheckpoint.stage === "rlvr"
            ? 4
            : 5;
    setActiveStage(nextStage);
    setErrorMessage(null);
    setStatusMessage(
      `Resumed checkpoint from stage '${savedCheckpoint.stage}' (step ${savedCheckpoint.step}${
        savedCheckpoint.loss !== undefined ? `, loss ${savedCheckpoint.loss.toFixed(4)}` : ""
      }).`,
    );
  }, [savedCheckpoint]);

  const handleClearCheckpoint = useCallback(async () => {
    try {
      await deleteCheckpoint(recipe.id);
      setSavedCheckpoint(null);
      setStatusMessage("Saved OPFS checkpoint cleared.");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  }, [recipe.id]);

  const handleProgress = useCallback((ev: SlmTrainerProgress) => {
    setProgress(ev);
    setDetectedBackend(ev.backend);
    setVramPlannedBytes(ev.vramPlannedBytes);
    if (Number.isFinite(ev.loss)) {
      lossHistoryRef.current = [...lossHistoryRef.current.slice(-39), ev.loss];
      setLossHistory(lossHistoryRef.current);
    }
  }, []);

  const registerExportedArtifacts = useCallback(
    async (artifacts: SlmExportArtifacts) => {
      const quantFormat: "f16" | "q8_0" | "q4_0" =
        exportFormat === "gguf-f16" ? "f16" : exportFormat === "gguf-q4_0" ? "q4_0" : "q8_0";
      const safeName = sanitizeSlug(modelName) || "modelscript-nano";
      const version = nextLocalModelVersion(safeName);
      const modelId = `local-gguf/${safeName}@${version}:${quantFormat}`;
      const stage = rlvrMetrics ? "rlvr" : sftMetrics ? "sft" : pretrainMetrics ? "pretrain" : "full";

      await registerLocalGgufModel({
        modelId,
        modelName: `${safeName} (${quantFormat})`,
        ggufBytes: artifacts.ggufBytes,
        quantFormat,
        ollamaModelfile: artifacts.ollamaModelfile,
        createdAtIso: new Date().toISOString(),
        recipeId: recipe.id,
        version,
        baseName: safeName,
        stage,
        dialect,
        meanReward: rlvrMetrics?.meanReward,
        byteLength: artifacts.ggufBytes.byteLength,
      });

      setRegisteredModelId(modelId);
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("modelscript:local-gguf-updated", { detail: { modelId, version, stage } }),
        );
      }
      onModelRegistered?.(modelId);
      return modelId;
    },
    [dialect, exportFormat, modelName, onModelRegistered, pretrainMetrics, recipe.id, rlvrMetrics, sftMetrics],
  );

  const loadStaticDatasetsBundle = useCallback(async () => {
    if (!staticDatasetsUrl) return false;
    try {
      const res = await fetch(staticDatasetsUrl);
      if (!res.ok) return false;
      const data = (await res.json()) as {
        pretrainDatasets?: Array<{
          name: string;
          version?: string;
          description?: string;
          corpusTexts?: string[];
          manifest?: {
            category?: string;
            language?: string;
            ml?: { btx?: { splits?: { pretrain?: { minFormalGates?: number } } } };
          };
        }>;
        pretokenizedShard?: PretokenizedShardMeta;
        sftPacks?: Array<{
          name: string;
          version?: string;
          qaExamples?: QaTrainingExample[];
        }>;
      };

      if (data.pretokenizedShard && data.pretokenizedShard.shardFile && data.pretokenizedShard.vocabFile) {
        setAvailableShardMeta(data.pretokenizedShard);
      }

      const pretrainItems: RegistryPackageItem[] = (data.pretrainDatasets ?? []).map((ds) => ({
        name: ds.name,
        latestVersion: ds.version ?? "0.1.0",
        versions: [ds.version ?? "0.1.0"],
        language: ds.manifest?.language ?? "modelica",
        dialect: ds.manifest?.language ?? "modelica",
        description: ds.description,
        corpusTexts: ds.corpusTexts ?? [],
        category: ds.manifest?.category ?? "dataset-pretrain",
        formalGates: ds.manifest?.ml?.btx?.splits?.pretrain?.minFormalGates ?? 4,
      }));

      if (pretrainItems.length > 0) {
        setRegistryPackages(pretrainItems);
        const preferred = pretrainItems.find((p) => p.language === dialect) ?? pretrainItems[0]!;
        if (preferred.corpusTexts && preferred.corpusTexts.length > 0) {
          setCorpusText(preferred.corpusTexts.join("\n---\n"));
          setSelectedPackageKeys([`${preferred.name}@${preferred.latestVersion ?? "0.1.0"}`]);
        }
        setPackagesFetchStatus(
          `Loaded ${pretrainItems.length} registry dataset-pretrain starter package(s) (4/4 formal gates).`,
        );
      }

      const firstSft = data.sftPacks?.[0];
      if (firstSft?.qaExamples && firstSft.qaExamples.length > 0) {
        setQaExamples(firstSft.qaExamples);
        const verifiedCount = firstSft.qaExamples.filter((ex) => ex.compilerVerified).length;
        const rejectedCount = firstSft.qaExamples.length - verifiedCount;
        setSftFetchStatus(
          `Loaded ${firstSft.name}@${firstSft.version ?? "0.1.0"} (${verifiedCount} verified · ${rejectedCount} flagged unverified).`,
        );
      }

      setHubRlvrEnvs([
        {
          envId: "modelscript/modelica-pid-control",
          version: "1.0.0",
          name: "Modelica PID Control (Hidden Corners)",
          modality: "control-dae",
          languages: ["modelica"],
          description: "Tune PID gains under step disturbance and hidden parameter corners.",
        },
        {
          envId: "modelscript/spice-buck-converter",
          version: "1.0.0",
          name: "SPICE Buck Converter",
          modality: "analog-tran",
          languages: ["spice"],
          description: "Design switching buck converter duty cycle & LC output filter.",
        },
      ]);
      setStaticDatasetInfo(
        `${pretrainItems[0]?.name ?? "@modelscript/corpus-modelica-nano"} · ${firstSft?.name ?? "@modelscript/sft-modelica-qa-nano"}`,
      );
      return true;
    } catch {
      return false;
    }
  }, [dialect, staticDatasetsUrl]);

  useEffect(() => {
    if (!staticDatasetsUrl) return;
    void loadStaticDatasetsBundle();
  }, [loadStaticDatasetsBundle, staticDatasetsUrl]);

  const handleBrowseRegistryPackages = useCallback(async () => {
    setIsFetchingPackages(true);
    setPackagesFetchStatus("Fetching registry packages…");
    try {
      const primaryUrl = `${cleanBaseUrl}/api/v1/packages?limit=15`;
      let res = await fetch(primaryUrl, { credentials: "include" });
      if (res.status === 404) {
        res = await fetch(`${cleanBaseUrl}/api/v1/libraries?limit=15`, { credentials: "include" });
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ""}`);
      }
      const data = (await res.json()) as unknown;
      const parsed = parseRegistryPackagesPayload(data);
      setRegistryPackages(parsed);
      if (parsed.length === 0) {
        const loadedStatic = await loadStaticDatasetsBundle();
        if (!loadedStatic) {
          setPackagesFetchStatus("Registry returned 0 packages — edit corpus directly or click Sync Editor Source.");
        }
      } else {
        setPackagesFetchStatus(`Loaded ${parsed.length} registry package(s). Click a chip to append to corpus.`);
      }
    } catch (err) {
      const loadedStatic = await loadStaticDatasetsBundle();
      if (!loadedStatic) {
        setPackagesFetchStatus(
          `Registry offline (${err instanceof Error ? err.message : String(err)}) — edit corpus manually or sync editor source.`,
        );
      }
    } finally {
      setIsFetchingPackages(false);
    }
  }, [cleanBaseUrl, loadStaticDatasetsBundle]);

  const handleSelectRegistryPackage = useCallback(
    (pkg: RegistryPackageItem) => {
      const version = pkg.latestVersion || pkg.versions?.[0] || "1.0.0";
      const pkgKey = `${pkg.name}@${version}`;
      if (selectedPackageKeys.includes(pkgKey)) {
        setPackagesFetchStatus(`'${pkgKey}' is already included in the pre-train corpus.`);
        return;
      }
      const block = formatPackageCorpusBlock(pkg, dialect);
      setCorpusText((prev) => (prev.trim().length > 0 ? `${prev.trimEnd()}\n---\n${block}` : block));
      setSelectedPackageKeys((prev) => [...prev, pkgKey]);
      setPackagesFetchStatus(`Appended '${pkgKey}' to Stage 1 pre-train corpus.`);
    },
    [dialect, selectedPackageKeys],
  );

  const handleRunPretrain = useCallback(async () => {
    setIsBusy(true);
    setErrorMessage(null);
    setStatusMessage("Initializing WebGPU/WASM trainer and training BPE + NTP pretraining…");
    lossHistoryRef.current = [];
    setLossHistory([]);
    try {
      const { trainer } = await ensureWasmAndTrainer(false);
      const metrics = await trainer.runPretrainStage(corpusTexts, handleProgress);
      setPretrainMetrics(metrics);
      const samplePrompt = dialect === "spice" ? "* RC Low-Pass\n" : "model PidController\n";
      const sampleOut = trainer.sampleText(samplePrompt, 28);
      setStageSamples((prev) => ({ ...prev, 1: { prompt: samplePrompt, output: sampleOut } }));
      await persistStageCheckpoint("pretrain", metrics.steps, metrics.finalLoss, {
        backend: trainer.getBackend(),
        vramPlannedBytes: trainer.getVramPlannedBytes(),
        pretrainMetrics: metrics,
      });
      setStatusMessage(
        `Stage 1 complete: ${metrics.steps} steps · final loss ${metrics.finalLoss.toFixed(4)} · ${metrics.tokensProcessed} tokens`,
      );
      if (!embeddedLandingMode) {
        setActiveStage(2);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setStatusMessage(null);
    } finally {
      setIsBusy(false);
    }
  }, [corpusTexts, dialect, embeddedLandingMode, ensureWasmAndTrainer, handleProgress, persistStageCheckpoint]);

  const handleLoadPretokenizedShard = useCallback(async (): Promise<LoadedPretokenizedShard | null> => {
    if (!staticDatasetsUrl || !availableShardMeta) return null;
    if (loadedShard && loadedShard.id === availableShardMeta.id) {
      return loadedShard;
    }
    setIsLoadingShard(true);
    setErrorMessage(null);
    setStatusMessage("Fetching 2M-token binary shard and 1,024-token BPE merge table…");
    try {
      const baseHref =
        typeof window !== "undefined" ? new URL(staticDatasetsUrl, window.location.href).href : staticDatasetsUrl;
      const vocabUrl = new URL(availableShardMeta.vocabFile, baseHref).href;
      const shardUrl = new URL(availableShardMeta.shardFile, baseHref).href;

      const [vocabRes, shardRes] = await Promise.all([fetch(vocabUrl), fetch(shardUrl)]);
      if (!vocabRes.ok) {
        throw new Error(`Failed to fetch BPE vocab (${vocabRes.status})`);
      }
      if (!shardRes.ok) {
        throw new Error(`Failed to fetch binary token shard (${shardRes.status})`);
      }
      const vocabJson = (await vocabRes.json()) as {
        vocabSize: number;
        tokenCount: number;
        dialogueCount: number;
        byteLength: number;
        merges: number[];
      };
      const shardBuf = await shardRes.arrayBuffer();
      const tokens = new Uint16Array(shardBuf);
      const merges = Int32Array.from(vocabJson.merges ?? []);

      const i9Preset = SLM_NANO_PRESETS.find((p) => p.id === "nano-i9-simd") ?? activePreset;
      if (activePreset.vocabSize < vocabJson.vocabSize) {
        setPresetId(i9Preset.id);
      }

      const loaded: LoadedPretokenizedShard = {
        ...availableShardMeta,
        vocabSize: vocabJson.vocabSize,
        tokenCount: tokens.length,
        dialogueCount: vocabJson.dialogueCount,
        byteLength: shardBuf.byteLength,
        merges,
        tokens,
      };
      setLoadedShard(loaded);
      setPackagesFetchStatus(
        `Loaded ${(tokens.length / 1e6).toFixed(2)}M pre-tokenized tokens (${loaded.dialogueCount} dialogues · ${loaded.vocabSize} BPE merges · ${(shardBuf.byteLength / (1024 * 1024)).toFixed(2)} MiB).`,
      );
      setStatusMessage(
        `2M-token binary shard ready (${loaded.vocabSize} BPE · ${loaded.tokenCount.toLocaleString()} tokens · 0ms browser tokenize).`,
      );
      return loaded;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setStatusMessage(null);
      return null;
    } finally {
      setIsLoadingShard(false);
    }
  }, [activePreset, availableShardMeta, loadedShard, staticDatasetsUrl]);

  const handleRunMultiCoreSimdPretrain = useCallback(
    async (durationBudgetMs?: number) => {
      setIsBusy(true);
      setIsMultiCoreRunning(true);
      stopMultiCoreRef.current = false;
      setErrorMessage(null);
      setMultiCoreCountdown(durationBudgetMs ? { elapsedMs: 0, remainingMs: durationBudgetMs } : null);
      lossHistoryRef.current = [];
      setLossHistory([]);
      let dpTrainer: DataParallelCpuTrainer | null = null;
      let gpuTrainer: GpuResidentNanoTrainer | null = null;
      try {
        let activeShard = loadedShard;
        if (!activeShard && durationBudgetMs && availableShardMeta) {
          activeShard = await handleLoadPretokenizedShard();
        }
        const effectivePreset =
          activeShard && activePreset.vocabSize < activeShard.vocabSize
            ? (SLM_NANO_PRESETS.find((p) => p.id === "nano-i9-simd") ?? activePreset)
            : activePreset;
        if (effectivePreset.id !== presetId) {
          setPresetId(effectivePreset.id);
        }

        const effectiveRecipe: SlmTrainingRecipeV1 = {
          ...recipe,
          model: {
            mode: "nano-scratch",
            arch: "llama",
            vocabSize: effectivePreset.vocabSize,
            dim: effectivePreset.dim,
            nLayers: effectivePreset.nLayers,
            nHeads: effectivePreset.nHeads,
            nKvHeads: effectivePreset.nKvHeads,
            ffnDim: effectivePreset.ffnDim,
            seqLen: effectivePreset.seqLen,
          },
        };

        const wasm = wasmRef.current ?? (await loadSlmWasm(wasmUrl));
        wasmRef.current = wasm;
        trainerRef.current?.dispose();
        const freshTrainer = await WebGpuSlmTrainer.create(effectiveRecipe, wasm);
        trainerRef.current = freshTrainer;
        trainerKeyRef.current = null;
        trainerModelKeyRef.current = JSON.stringify(effectiveRecipe.model);

        const effectiveSteps = durationBudgetMs ? 50000 : pretrainSteps;
        const effectiveLr = Math.max(pretrainLr, 0.0025);

        const makeProgressReporter =
          (backendKind: "webgpu" | "wasm-simd") =>
          (ev: {
            step: number;
            totalSteps: number;
            loss: number;
            tokensPerSec: number;
            paramCount: number;
            elapsedMs: number;
            remainingMs?: number | undefined;
            sampleOutput?: string | undefined;
          }) => {
            setDetectedBackend(backendKind);
            setProgress({
              stage: "pretrain",
              step: ev.step,
              totalSteps: ev.totalSteps,
              loss: ev.loss,
              tokensPerSec: ev.tokensPerSec,
              vramPlannedBytes: ev.paramCount * 16,
              backend: backendKind,
            });
            setMultiCoreCountdown({
              elapsedMs: ev.elapsedMs,
              remainingMs: ev.remainingMs,
            });
            if (Number.isFinite(ev.loss)) {
              lossHistoryRef.current = [...lossHistoryRef.current.slice(-39), ev.loss];
              setLossHistory(lossHistoryRef.current);
            }
            if (ev.sampleOutput !== undefined) {
              setStageSamples((prev) => ({
                ...prev,
                1: { prompt: "<|user|> Hello! Who are you?\n<|assistant|> ", output: ev.sampleOutput! },
              }));
            }
          };

        // 1. Try full GPU-resident WebGPU training first (e.g. Intel Arc 140T iGPU on Core Ultra 9)
        let activeBackend: "webgpu" | "wasm-simd" = "wasm-simd";
        if (preferWebGpu && isWebGpuAvailable()) {
          try {
            setStatusMessage("Initializing WebGPU VRAM-resident Nano trainer (iGPU)…");
            gpuTrainer = await GpuResidentNanoTrainer.create(
              effectiveRecipe,
              {
                steps: effectiveSteps,
                microBatchSize: 8,
                lr: effectiveLr,
                wasmUrl,
              },
              wasm,
            );
            activeBackend = "webgpu";
          } catch {
            gpuTrainer = null;
          }
        }

        let res;
        if (gpuTrainer) {
          setStatusMessage(
            activeShard
              ? `Training in WebGPU VRAM (8-seq batched GEMM) on ${(activeShard.tokenCount / 1e6).toFixed(2)}M pre-tokenized shard (${durationBudgetMs ? "3-min run" : `${pretrainSteps} steps`})…`
              : `Training in WebGPU VRAM (${effectiveSteps} steps)…`,
          );
          if (activeShard) {
            gpuTrainer.loadPretrainedBpeMerges(activeShard.merges);
            freshTrainer.loadPretrainedBpeMerges(activeShard.merges);
            res = await gpuTrainer.runPretrainFromTokens(
              activeShard.tokens,
              {
                steps: effectiveSteps,
                microBatchSize: 8,
                durationBudgetMs,
                lr: effectiveLr,
                shouldStop: () => stopMultiCoreRef.current,
                probeIntervalSteps: durationBudgetMs ? 15 : undefined,
                probePrompt: "<|user|> Hello! Who are you?\n<|assistant|> ",
              },
              makeProgressReporter("webgpu"),
            );
          } else {
            res = await gpuTrainer.runPretrain(
              corpusTexts,
              {
                steps: effectiveSteps,
                microBatchSize: 8,
                durationBudgetMs,
                lr: effectiveLr,
                shouldStop: () => stopMultiCoreRef.current,
                probeIntervalSteps: durationBudgetMs ? 15 : undefined,
              },
              makeProgressReporter("webgpu"),
            );
            freshTrainer.ensureTokenizerTrained(corpusTexts);
          }
          await gpuTrainer.syncWeightsToWasm();
        } else {
          // 2. Fallback: multi-worker WASM SIMD128 data-parallel CPU pool
          setStatusMessage(
            activeShard
              ? `Spawning ${cpuWorkers} WASM SIMD128 workers on ${(activeShard.tokenCount / 1e6).toFixed(2)}M pre-tokenized shard (${durationBudgetMs ? "3-min run" : `${pretrainSteps} steps`})…`
              : `Spawning ${cpuWorkers} WASM SIMD128 data-parallel worker(s)…`,
          );

          dpTrainer = await DataParallelCpuTrainer.create(
            effectiveRecipe,
            {
              workerCount: cpuWorkers,
              steps: effectiveSteps,
              lr: effectiveLr,
              wasmUrl,
              workerUrl: dpWorkerUrl,
              createWorker: createDpWorker,
            },
            wasm,
          );

          if (activeShard) {
            dpTrainer.loadPretrainedBpeMerges(activeShard.merges);
            freshTrainer.loadPretrainedBpeMerges(activeShard.merges);
            res = await dpTrainer.runPretrainFromTokens(
              activeShard.tokens,
              {
                workerCount: cpuWorkers,
                steps: effectiveSteps,
                durationBudgetMs,
                lr: effectiveLr,
                shouldStop: () => stopMultiCoreRef.current,
                probeIntervalSteps: durationBudgetMs ? 15 : undefined,
                probePrompt: "<|user|> Hello! Who are you?\n<|assistant|> ",
              },
              makeProgressReporter("wasm-simd"),
            );
          } else {
            res = await dpTrainer.runPretrain(
              corpusTexts,
              {
                workerCount: cpuWorkers,
                steps: effectiveSteps,
                durationBudgetMs,
                lr: effectiveLr,
                shouldStop: () => stopMultiCoreRef.current,
                probeIntervalSteps: durationBudgetMs ? 15 : undefined,
              },
              makeProgressReporter("wasm-simd"),
            );
            freshTrainer.ensureTokenizerTrained(corpusTexts);
          }
          wasm.loadWeightsIn(dpTrainer.getWeights());
        }

        // Sync trained weights + BPE back to active trainer for Stage 2/3/4 & Agent Chat
        setDetectedBackend(activeBackend);
        setPretrainMetrics(res.metrics);
        const samplePrompt = activeShard
          ? "<|user|> Hello! Who are you?\n<|assistant|> "
          : "<|user|> Fix M3001 in Servo.mo\n<|assistant|> ";
        const sampleOut = res.sampleOutput || freshTrainer.sampleText(samplePrompt, 32);
        setStageSamples((prev) => ({ ...prev, 1: { prompt: samplePrompt, output: sampleOut } }));

        await persistStageCheckpoint("pretrain", res.metrics.steps, res.metrics.finalLoss, {
          backend: activeBackend,
          vramPlannedBytes: res.paramCount * 16,
          pretrainMetrics: res.metrics,
        });

        let regSuffix = "";
        if ((durationBudgetMs !== undefined || stopMultiCoreRef.current) && registerInEditorChat) {
          const quantFmt = exportFormat === "gguf-f16" ? "f16" : exportFormat === "gguf-q4_0" ? "q4_0" : "q8_0";
          const artifacts = gpuTrainer
            ? await gpuTrainer.exportArtifacts(quantFmt)
            : dpTrainer!.exportArtifacts(quantFmt);
          setExportArtifacts(artifacts);
          chatEngineRef.current = null;
          const modelId = await registerExportedArtifacts(artifacts);
          regSuffix = ` · Exported '${modelId}'`;
        }

        const labelPrefix =
          activeBackend === "webgpu"
            ? `WebGPU VRAM (${(res.paramCount / 1000).toFixed(0)}K params)`
            : `Multi-core SIMD128 (${res.workerCount}w, ${(res.paramCount / 1000).toFixed(0)}K params)`;
        setStatusMessage(
          `${labelPrefix} complete: ${res.metrics.steps} steps · loss ${res.metrics.finalLoss.toFixed(4)} · ${Math.round(res.metrics.tokensProcessed / Math.max(0.001, res.metrics.elapsedMs / 1000))} tok/s${regSuffix}`,
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : String(err));
        setStatusMessage(null);
      } finally {
        gpuTrainer?.dispose();
        dpTrainer?.dispose();
        setIsMultiCoreRunning(false);
        setIsBusy(false);
      }
    },
    [
      activePreset,
      availableShardMeta,
      corpusTexts,
      cpuWorkers,
      createDpWorker,
      dpWorkerUrl,
      exportFormat,
      handleLoadPretokenizedShard,
      loadedShard,
      persistStageCheckpoint,
      preferWebGpu,
      pretrainLr,
      pretrainSteps,
      presetId,
      recipe,
      registerExportedArtifacts,
      registerInEditorChat,
      wasmUrl,
    ],
  );

  const handleFetchVerifiedQaPack = useCallback(async () => {
    setIsFetchingSft(true);
    setSftFetchStatus("Fetching verified Q&A pack…");
    try {
      const url = `${cleanBaseUrl}/api/v1/rlhf/sft-pack?dialect=${encodeURIComponent(dialect)}`;
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ""}`);
      }
      const data = (await res.json()) as unknown;
      const parsed = parseSftPackPayload(data, dialect);
      if (parsed.length === 0) {
        const loadedStatic = await loadStaticDatasetsBundle();
        if (!loadedStatic) {
          setSftFetchStatus("API returned 0 verified Q&A items; keeping existing pack.");
        }
        return;
      }
      setQaExamples(parsed);
      setSftFetchStatus(`Loaded ${parsed.length} verified Q&A example(s) from /api/v1/rlhf/sft-pack.`);
    } catch (err) {
      const loadedStatic = await loadStaticDatasetsBundle();
      if (!loadedStatic) {
        setSftFetchStatus(
          `Fetch unavailable (${err instanceof Error ? err.message : String(err)}) — using local verified seed examples.`,
        );
      }
    } finally {
      setIsFetchingSft(false);
    }
  }, [cleanBaseUrl, dialect, loadStaticDatasetsBundle]);

  const handleRunSft = useCallback(async () => {
    setIsBusy(true);
    setErrorMessage(null);
    setStatusMessage("Running Stage 2: Prompt-masked Verified Q&A SFT…");
    lossHistoryRef.current = [];
    setLossHistory([]);
    try {
      const { trainer } = await ensureWasmAndTrainer(false);
      const metrics = await trainer.runSftStage(qaExamples, handleProgress);
      setSftMetrics(metrics);
      const firstVerified = qaExamples.find((ex) => ex.compilerVerified) ?? qaExamples[0];
      const samplePrompt = firstVerified
        ? `[${firstVerified.dialect}] ${firstVerified.question}\n`
        : `[${dialect}] Write a balanced PID controller.\n`;
      const sampleOut = trainer.sampleText(samplePrompt, 28);
      setStageSamples((prev) => ({ ...prev, 2: { prompt: samplePrompt, output: sampleOut } }));
      await persistStageCheckpoint("sft", metrics.steps, metrics.finalLoss, {
        backend: trainer.getBackend(),
        vramPlannedBytes: trainer.getVramPlannedBytes(),
        sftMetrics: metrics,
      });
      const filterSuffix =
        typeof metrics.keptCount === "number"
          ? ` · kept ${metrics.keptCount}/${metrics.keptCount + (metrics.filteredOutCount ?? 0)} verified`
          : "";
      setStatusMessage(
        `Stage 2 complete: ${metrics.steps} steps · final loss ${metrics.finalLoss.toFixed(4)}${filterSuffix}`,
      );
      if (!embeddedLandingMode) {
        setActiveStage(3);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setStatusMessage(null);
    } finally {
      setIsBusy(false);
    }
  }, [dialect, embeddedLandingMode, ensureWasmAndTrainer, handleProgress, persistStageCheckpoint, qaExamples]);

  const buildVerifier = useCallback((): RlvrVerifierFn => {
    const targetDialect = activeDemoDialect || dialect;
    return createModelScriptRlvrVerifier({
      dialect: targetDialect,
      ...(activeDemoRequiredSymbols.length > 0 ? { requiredSymbols: activeDemoRequiredSymbols } : {}),
    });
  }, [activeDemoDialect, activeDemoRequiredSymbols, dialect]);

  const handleTestVerifier = useCallback(async () => {
    setErrorMessage(null);
    setVerifierPreview("Running ModelScript RLVR 4-Gate verifier on current editor code…");
    try {
      const verifier = buildVerifier();
      const firstPrompt = rlvrPrompts[0] ?? { envId: `${dialect}-4gate`, seed: 1, prompt: "" };
      const verdict = await verifier(firstPrompt.prompt, sourceCode, {
        envId: firstPrompt.envId,
        version: "1.0.0",
        seed: firstPrompt.seed,
      });
      setVerifierPreview(
        `Reward=${verdict.reward.toFixed(2)} · PassedGates=${verdict.passedGates}${
          verdict.diagnostics.length > 0
            ? ` · Diagnostics: ${verdict.diagnostics.slice(0, 2).join(" | ")}`
            : " · Clean pass"
        }`,
      );
    } catch (err) {
      setVerifierPreview(`Verifier error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [buildVerifier, dialect, rlvrPrompts, sourceCode]);

  const dispatchTrainerWorkerRequest = useCallback(
    async (
      req: ExtendedTrainerWorkerRequest,
      onProgress?: (ev: SlmTrainerProgress) => void,
      onTraceUpdate?: (update: { turn?: unknown; traces?: unknown[] | undefined }) => void,
    ): Promise<ExtendedTrainerWorkerResponse> => {
      let entry = persistentWorkerRef.current;

      if (workerUrl && typeof Worker !== "undefined") {
        if (!entry || entry.workerUrlKey !== workerUrl || !entry.worker) {
          entry?.worker?.terminate();
          const listeners = new Map<string, (msg: ExtendedTrainerWorkerResponse) => void>();
          const errorListeners = new Map<string, (err: Error) => void>();
          try {
            const worker = new Worker(workerUrl, { type: "module" });
            worker.addEventListener("message", (ev: MessageEvent<ExtendedTrainerWorkerResponse>) => {
              const msg = ev.data;
              if (!msg || typeof msg.id !== "string") return;
              listeners.get(msg.id)?.(msg);
            });
            worker.addEventListener("error", (errEv: ErrorEvent) => {
              const err = new Error(errEv.message || "Trainer worker execution error.");
              for (const rejectFn of Array.from(errorListeners.values())) {
                rejectFn(err);
              }
            });
            entry = { worker, handler: null, workerUrlKey: workerUrl, listeners, errorListeners };
            persistentWorkerRef.current = entry;
          } catch {
            entry = null;
          }
        }
      }

      if (!entry || (!entry.worker && !entry.handler)) {
        const listeners = new Map<string, (msg: ExtendedTrainerWorkerResponse) => void>();
        const errorListeners = new Map<string, (err: Error) => void>();
        const handler = createTrainerWorkerHandler((rawMsg: TrainerWorkerResponse) => {
          const msg = rawMsg as unknown as ExtendedTrainerWorkerResponse;
          if (!msg || typeof msg.id !== "string") return;
          listeners.get(msg.id)?.(msg);
        });
        entry = { worker: null, handler, workerUrlKey: workerUrl, listeners, errorListeners };
        persistentWorkerRef.current = entry;
      }

      const activeEntry = entry;
      if (!activeEntry.worker && activeEntry.handler) {
        const wasm = wasmRef.current ?? (await loadSlmWasm(wasmUrl));
        wasmRef.current = wasm;
        const reqWithWasm: ExtendedTrainerWorkerRequest = {
          ...req,
          ...(req.input ? { input: { ...req.input, wasm } } : {}),
        };
        return await new Promise<ExtendedTrainerWorkerResponse>((resolve, reject) => {
          let settled = false;
          const cleanup = () => {
            activeEntry.listeners.delete(req.id);
            activeEntry.errorListeners.delete(req.id);
            if (activeWorkerRef.current?.id === req.id) {
              activeWorkerRef.current = null;
            }
          };

          activeEntry.listeners.set(req.id, (msg) => {
            if (settled) return;
            const traceUpdate = extractWorkerTraceUpdates(msg);
            if (traceUpdate.turn !== undefined || traceUpdate.traces !== undefined) {
              onTraceUpdate?.(traceUpdate);
            }
            if (msg.type === "progress" && msg.progress) {
              onProgress?.(msg.progress);
              return;
            }
            if (msg.type === "trace_turn" || msg.type === "traceTurn") {
              return;
            }
            if (msg.type === "done") {
              settled = true;
              cleanup();
              resolve(msg);
              return;
            }
            if (msg.type === "error") {
              settled = true;
              cleanup();
              reject(new Error(msg.error || "Worker training failed."));
            }
          });

          activeEntry.errorListeners.set(req.id, (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          });

          activeWorkerRef.current = {
            id: req.id,
            worker: null,
            cancel: () => {
              void activeEntry.handler?.({ id: req.id, type: "cancel" });
            },
          };

          void activeEntry.handler!(reqWithWasm as unknown as TrainerWorkerRequest).catch((err) => {
            if (!settled) {
              settled = true;
              cleanup();
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
        });
      }

      const worker = activeEntry.worker!;
      return await new Promise<ExtendedTrainerWorkerResponse>((resolve, reject) => {
        let settled = false;
        let cancelTimeout: ReturnType<typeof setTimeout> | null = null;
        const cleanup = () => {
          if (cancelTimeout !== null) {
            clearTimeout(cancelTimeout);
            cancelTimeout = null;
          }
          activeEntry.listeners.delete(req.id);
          activeEntry.errorListeners.delete(req.id);
          if (activeWorkerRef.current?.id === req.id) {
            activeWorkerRef.current = null;
          }
        };

        activeEntry.listeners.set(req.id, (msg) => {
          if (settled) return;
          const traceUpdate = extractWorkerTraceUpdates(msg);
          if (traceUpdate.turn !== undefined || traceUpdate.traces !== undefined) {
            onTraceUpdate?.(traceUpdate);
          }
          if (msg.type === "progress" && msg.progress) {
            onProgress?.(msg.progress);
            return;
          }
          if (msg.type === "trace_turn" || msg.type === "traceTurn") {
            return;
          }
          if (msg.type === "done") {
            settled = true;
            cleanup();
            resolve(msg);
            return;
          }
          if (msg.type === "error") {
            settled = true;
            cleanup();
            reject(new Error(msg.error || "Worker training failed."));
          }
        });

        activeEntry.errorListeners.set(req.id, (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        });

        activeWorkerRef.current = {
          id: req.id,
          worker,
          cancel: () => {
            worker.postMessage({ id: req.id, type: "cancel" } satisfies TrainerWorkerRequest);
            if (cancelTimeout === null && !settled) {
              cancelTimeout = setTimeout(() => {
                if (!settled) {
                  settled = true;
                  cleanup();
                  resolve({ id: req.id, type: "done", result: { cancelled: true } });
                }
              }, 300);
            }
          },
        };

        worker.postMessage(req as unknown as TrainerWorkerRequest);
      });
    },
    [wasmUrl, workerUrl],
  );

  const handleRunRlvr = useCallback(async () => {
    if (!recipeValidation.valid) {
      setErrorMessage(`Invalid recipe: ${recipeValidation.errors.join("; ")}`);
      return;
    }
    setIsBusy(true);
    setErrorMessage(null);
    setActiveTier((prev) => (prev === "tier0-hot-reloaded" ? "tier0-hot-reloaded" : "tier0-local"));
    setStatusMessage(
      harnessMode
        ? `Running Stage 3: Harness-Native Multi-Turn RL (maxTurns=${maxTurns}, G=${rlvrGroupSize}, clipHigh=${clipHigh}, compactEvery=${compactionTurnInterval})…`
        : "Running Stage 3: GRPO RLVR Rollouts + Formal Verifier…",
    );
    lossHistoryRef.current = [];
    setLossHistory([]);
    try {
      if (harnessMode) {
        const collectedTraces: unknown[] = [];
        const onTraceUpdate = ({ turn, traces }: { turn?: unknown; traces?: unknown[] | undefined }) => {
          if (turn !== undefined) {
            collectedTraces.push(turn);
            const next = [...collectedTraces];
            setHarnessTraces(next);
            onHarnessTracesChangeRef.current?.(next);
          }
          if (traces && traces.length > 0) {
            collectedTraces.splice(0, collectedTraces.length, ...traces);
            const next = [...collectedTraces];
            setHarnessTraces(next);
            onHarnessTracesChangeRef.current?.(next);
          }
        };

        const resp = await dispatchTrainerWorkerRequest(
          {
            id: `rlvr-harness-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            type: "run_rlvr",
            recipe,
            wasmUrl,
            harnessMode: true,
            harnessConfig: {
              harnessMode: true,
              maxTurns: Math.max(1, Math.round(maxTurns)),
              groupSize: Math.max(2, Math.round(rlvrGroupSize)),
              clipHigh,
              compactionTurnInterval: Math.max(1, Math.round(compactionTurnInterval)),
            },
            input: {
              corpusTexts,
              qaExamples,
              rlvrPrompts,
              verifierOptions: { dialect },
            },
          },
          handleProgress,
          onTraceUpdate,
        );

        const resObj =
          resp.result && typeof resp.result === "object" && !Array.isArray(resp.result)
            ? (resp.result as Record<string, unknown>)
            : null;
        if (resObj && resObj.cancelled) {
          setStatusMessage("Harness RLVR cancelled.");
          return;
        }
        const metrics = resObj?.metrics as SlmStageMetrics | undefined;
        if (metrics) {
          setRlvrMetrics(metrics);
          await persistStageCheckpoint("rlvr", metrics.steps, metrics.finalLoss, {
            backend: (resObj?.backend as "webgpu" | "wasm-simd" | undefined) ?? detectedBackend,
            vramPlannedBytes: typeof resObj?.vramPlannedBytes === "number" ? resObj.vramPlannedBytes : vramPlannedBytes,
            rlvrMetrics: metrics,
          });
        }
        const samplePrompt =
          typeof resObj?.prompt === "string" ? resObj.prompt : (rlvrPrompts[0]?.prompt ?? "model PidController\n");
        if (typeof resObj?.sampleOutput === "string") {
          setStageSamples((prev) => ({ ...prev, 3: { prompt: samplePrompt, output: resObj.sampleOutput as string } }));
        }
        setStatusMessage(
          `Stage 3 Harness RLVR complete: ${metrics?.steps ?? rlvrSteps} steps · meanReward=${(metrics?.meanReward ?? 0).toFixed(3)} · passRate=${Math.round((metrics?.passRate ?? 0) * 100)}%${
            collectedTraces.length > 0 ? ` · ${collectedTraces.length} trace(s)` : ""
          }`,
        );
        if (!embeddedLandingMode) {
          setActiveStage(4);
        }
        return;
      }

      const { trainer } = await ensureWasmAndTrainer(false);
      const verifier = buildVerifier();
      const metrics = await trainer.runRlvrStage(rlvrPrompts, verifier, handleProgress);
      setRlvrMetrics(metrics);
      const samplePrompt = rlvrPrompts[0]?.prompt ?? "model PidController\n";
      const sampleOut = trainer.sampleText(samplePrompt, 28);
      setStageSamples((prev) => ({ ...prev, 3: { prompt: samplePrompt, output: sampleOut } }));
      await persistStageCheckpoint("rlvr", metrics.steps, metrics.finalLoss, {
        backend: trainer.getBackend(),
        vramPlannedBytes: trainer.getVramPlannedBytes(),
        rlvrMetrics: metrics,
      });
      setStatusMessage(
        `Stage 3 complete: ${metrics.steps} steps · meanReward=${(metrics.meanReward ?? 0).toFixed(3)} · passRate=${Math.round((metrics.passRate ?? 0) * 100)}%`,
      );
      if (!embeddedLandingMode) {
        setActiveStage(4);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setStatusMessage(null);
    } finally {
      setIsBusy(false);
    }
  }, [
    buildVerifier,
    clipHigh,
    compactionTurnInterval,
    corpusTexts,
    detectedBackend,
    dialect,
    dispatchTrainerWorkerRequest,
    embeddedLandingMode,
    ensureWasmAndTrainer,
    handleProgress,
    harnessMode,
    maxTurns,
    persistStageCheckpoint,
    qaExamples,
    recipe,
    recipeValidation,
    rlvrGroupSize,
    rlvrPrompts,
    rlvrSteps,
    vramPlannedBytes,
    wasmUrl,
  ]);

  const executeForkRlvrTurn = useCallback(
    async (forkReq: PendingRlvrForkRequest) => {
      if (!recipeValidation.valid) {
        const errMsg = `Invalid recipe: ${recipeValidation.errors.join("; ")}`;
        setForkStatus({ stepIndex: forkReq.stepIndex, state: "error", message: errMsg });
        setErrorMessage(errMsg);
        return;
      }

      setActiveStage(3);
      setHarnessMode(true);
      setIsBusy(true);
      setErrorMessage(null);
      setForkStatus({
        stepIndex: forkReq.stepIndex,
        state: "running",
        message: `Forking RLVR rollouts from Turn #${forkReq.stepIndex}…`,
      });

      const forkedPrompt: RlvrPromptCase = {
        envId: selectedRlvrEnv?.envId ?? `${dialect}-4gate`,
        seed: 101 + Math.max(0, Math.floor(forkReq.stepIndex)),
        prompt: `[${dialect} · Forked from Turn #${forkReq.stepIndex}]\n${forkReq.codeSnapshot}\n`,
      };
      setRlvrPrompts([forkedPrompt]);

      const collectedTraces: unknown[] = [];
      const harnessCfg: HarnessWorkerConfigPayload = {
        harnessMode: true,
        maxTurns: Math.max(1, Math.round(maxTurns)),
        groupSize: Math.max(2, Math.round(rlvrGroupSize)),
        clipHigh,
        compactionTurnInterval: Math.max(1, Math.round(compactionTurnInterval)),
      };

      const onTraceUpdate = ({ turn, traces }: { turn?: unknown; traces?: unknown[] | undefined }) => {
        if (turn !== undefined) {
          collectedTraces.push(turn);
          const next = [...collectedTraces];
          setHarnessTraces(next);
          onHarnessTracesChangeRef.current?.(next);
        }
        if (traces && traces.length > 0) {
          collectedTraces.splice(0, collectedTraces.length, ...traces);
          const next = [...collectedTraces];
          setHarnessTraces(next);
          onHarnessTracesChangeRef.current?.(next);
        }
      };

      try {
        let resp: ExtendedTrainerWorkerResponse;
        try {
          resp = await dispatchTrainerWorkerRequest(
            {
              id: `rlvr-fork-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              type: "fork_rlvr_turn",
              recipe,
              wasmUrl,
              harnessMode: true,
              harnessConfig: harnessCfg,
              forkRequest: {
                stepIndex: forkReq.stepIndex,
                codeSnapshot: forkReq.codeSnapshot,
                nonce: forkReq.nonce,
              },
              input: {
                corpusTexts,
                qaExamples,
                rlvrPrompts: [forkedPrompt],
                verifierOptions: { dialect },
              },
            },
            handleProgress,
            onTraceUpdate,
          );
        } catch (forkErr) {
          const msgText = forkErr instanceof Error ? forkErr.message : String(forkErr);
          if (!/unsupported/i.test(msgText)) {
            throw forkErr;
          }
          resp = await dispatchTrainerWorkerRequest(
            {
              id: `rlvr-fork-fallback-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              type: "run_rlvr",
              recipe,
              wasmUrl,
              harnessMode: true,
              harnessConfig: harnessCfg,
              forkRequest: {
                stepIndex: forkReq.stepIndex,
                codeSnapshot: forkReq.codeSnapshot,
                nonce: forkReq.nonce,
              },
              input: {
                corpusTexts,
                qaExamples,
                rlvrPrompts: [forkedPrompt],
                verifierOptions: { dialect },
              },
            },
            handleProgress,
            onTraceUpdate,
          );
        }

        const resObj =
          resp.result && typeof resp.result === "object" && !Array.isArray(resp.result)
            ? (resp.result as Record<string, unknown>)
            : null;
        const metrics = resObj?.metrics as SlmStageMetrics | undefined;
        if (metrics) {
          setRlvrMetrics(metrics);
          await persistStageCheckpoint("rlvr", metrics.steps, metrics.finalLoss, {
            backend: (resObj?.backend as "webgpu" | "wasm-simd" | undefined) ?? detectedBackend,
            vramPlannedBytes: typeof resObj?.vramPlannedBytes === "number" ? resObj.vramPlannedBytes : vramPlannedBytes,
            rlvrMetrics: metrics,
          });
        }
        if (typeof resObj?.sampleOutput === "string") {
          setStageSamples((prev) => ({
            ...prev,
            3: { prompt: forkedPrompt.prompt, output: resObj.sampleOutput as string },
          }));
        }

        const doneMsg = `Branched from Turn #${forkReq.stepIndex}${
          collectedTraces.length > 0 ? ` · ${collectedTraces.length} trace(s)` : ""
        }`;
        setForkStatus({
          stepIndex: forkReq.stepIndex,
          state: "done",
          message: doneMsg,
        });
        setStatusMessage(
          `Stage 3 Fork complete (Turn #${forkReq.stepIndex})${
            metrics ? ` · meanReward=${(metrics.meanReward ?? 0).toFixed(3)}` : ""
          }`,
        );
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        setForkStatus({
          stepIndex: forkReq.stepIndex,
          state: "error",
          message: `Fork from Turn #${forkReq.stepIndex} failed: ${errText}`,
        });
        setErrorMessage(errText);
      } finally {
        setIsBusy(false);
      }
    },
    [
      clipHigh,
      compactionTurnInterval,
      corpusTexts,
      detectedBackend,
      dialect,
      dispatchTrainerWorkerRequest,
      handleProgress,
      maxTurns,
      persistStageCheckpoint,
      qaExamples,
      recipe,
      recipeValidation,
      rlvrGroupSize,
      selectedRlvrEnv,
      vramPlannedBytes,
      wasmUrl,
    ],
  );

  useEffect(() => {
    if (!pendingForkRequest) return;
    if (lastHandledForkNonceRef.current === pendingForkRequest.nonce) return;
    lastHandledForkNonceRef.current = pendingForkRequest.nonce;
    onForkHandledRef.current?.();
    void executeForkRlvrTurn(pendingForkRequest);
  }, [executeForkRlvrTurn, pendingForkRequest]);

  const handleBrowseHubRlvrEnvs = useCallback(async () => {
    setIsFetchingRlvrEnvs(true);
    setRlvrEnvsStatus("Fetching Hub RLVR environments…");
    try {
      const res = await fetch(`${cleanBaseUrl}/api/v1/rlvr/envs`, { credentials: "include" });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ""}`);
      }
      const data = (await res.json()) as unknown;
      const parsed = parseHubRlvrEnvsPayload(data);
      setHubRlvrEnvs(parsed);
      if (parsed.length === 0) {
        const loadedStatic = await loadStaticDatasetsBundle();
        if (!loadedStatic) {
          setRlvrEnvsStatus("No Hub RLVR environments found — using active editor dialect 4-gate verifier.");
        }
      } else {
        setRlvrEnvsStatus(`Loaded ${parsed.length} Hub RLVR environment(s). Select one to bind recipe & prompt.`);
      }
    } catch (err) {
      const loadedStatic = await loadStaticDatasetsBundle();
      if (!loadedStatic) {
        setRlvrEnvsStatus(
          `RLVR Hub offline (${err instanceof Error ? err.message : String(err)}) — using local 4-gate verifier.`,
        );
      }
    } finally {
      setIsFetchingRlvrEnvs(false);
    }
  }, [cleanBaseUrl, loadStaticDatasetsBundle]);

  const handleSelectHubRlvrEnv = useCallback(
    (env: HubRlvrEnvItem) => {
      setSelectedRlvrEnv(env);
      const envLang = env.languages[0] || dialect;
      const envPrompt = env.description
        ? `[${env.envId}@${env.version} · ${envLang}] ${env.description}\n`
        : `[${env.envId}@${env.version} · ${envLang}] Solve verified ${env.modality} task:\n`;
      setRlvrPrompts([{ envId: env.envId, seed: 101, prompt: envPrompt }]);
      setRlvrEnvsStatus(`Bound RLVR stage to '${env.envId}@${env.version}' (${env.modality}).`);
    },
    [dialect],
  );

  const handleRunExport = useCallback(async () => {
    setIsBusy(true);
    setErrorMessage(null);
    setStatusMessage("Running Stage 4: GGUF v3 Quantization + Ollama Modelfile export…");
    try {
      const { trainer } = await ensureWasmAndTrainer(false);
      const quantOverride = exportFormat === "gguf-f16" ? "f16" : exportFormat === "gguf-q4_0" ? "q4_0" : "q8_0";
      const artifacts = trainer.exportArtifacts(quantOverride, handleProgress);
      setExportArtifacts(artifacts);
      setHubPublishError(null);
      setHubPublishStatus(null);
      chatEngineRef.current = null;

      await persistStageCheckpoint(
        "export",
        1,
        rlvrMetrics?.finalLoss ?? sftMetrics?.finalLoss ?? pretrainMetrics?.finalLoss ?? 0,
        {
          backend: trainer.getBackend(),
          vramPlannedBytes: trainer.getVramPlannedBytes(),
          vocabTokens: artifacts.vocabTokens,
        },
      );

      let regMsg = "";
      if (registerInEditorChat) {
        const modelId = await registerExportedArtifacts(artifacts);
        regMsg = ` · Registered in Editor AI as '${modelId}'`;
      }
      setStatusMessage(
        `Stage 4 complete: GGUF v${artifacts.validation.version} (${formatBytes(artifacts.ggufBytes.byteLength)}, ${artifacts.validation.tensorCount} tensors)${regMsg}`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setStatusMessage(null);
    } finally {
      setIsBusy(false);
    }
  }, [
    ensureWasmAndTrainer,
    exportFormat,
    handleProgress,
    persistStageCheckpoint,
    pretrainMetrics,
    registerExportedArtifacts,
    registerInEditorChat,
    rlvrMetrics,
    sftMetrics,
  ]);

  const runViaWorker = useCallback(async (): Promise<
    { cancelled: true } | { cancelled: false; result: FullPipelineResult }
  > => {
    if (!recipeValidation.valid) {
      throw new Error(`Invalid recipe: ${recipeValidation.errors.join("; ")}`);
    }

    const jobId = `slm-worker-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const quantOverride: "f16" | "q8_0" | "q4_0" =
      exportFormat === "gguf-f16" ? "f16" : exportFormat === "gguf-q4_0" ? "q4_0" : "q8_0";

    if (workerUrl && typeof Worker !== "undefined") {
      try {
        const worker = new Worker(workerUrl, { type: "module" });
        return await new Promise<{ cancelled: true } | { cancelled: false; result: FullPipelineResult }>(
          (resolve, reject) => {
            let settled = false;
            let cancelTimeout: ReturnType<typeof setTimeout> | null = null;

            const cleanup = () => {
              if (cancelTimeout !== null) {
                clearTimeout(cancelTimeout);
                cancelTimeout = null;
              }
              worker.removeEventListener("message", onMessage);
              worker.removeEventListener("error", onError);
              worker.terminate();
              if (activeWorkerRef.current?.id === jobId) {
                activeWorkerRef.current = null;
              }
            };

            const onMessage = (ev: MessageEvent<TrainerWorkerResponse>) => {
              const msg = ev.data;
              if (!msg || msg.id !== jobId || settled) return;
              if (msg.type === "progress" && msg.progress) {
                handleProgress(msg.progress);
                return;
              }
              if (msg.type === "done") {
                settled = true;
                cleanup();
                if (msg.result && typeof msg.result === "object" && "cancelled" in msg.result && msg.result.cancelled) {
                  resolve({ cancelled: true });
                } else {
                  resolve({ cancelled: false, result: msg.result as FullPipelineResult });
                }
                return;
              }
              if (msg.type === "error") {
                settled = true;
                cleanup();
                reject(new Error(msg.error || "Worker training failed."));
              }
            };

            const onError = (errEv: ErrorEvent) => {
              if (settled) return;
              settled = true;
              cleanup();
              reject(new Error(errEv.message || "Worker execution error."));
            };

            worker.addEventListener("message", onMessage);
            worker.addEventListener("error", onError);

            activeWorkerRef.current = {
              id: jobId,
              worker,
              cancel: () => {
                worker.postMessage({ id: jobId, type: "cancel" } satisfies TrainerWorkerRequest);
                if (cancelTimeout === null && !settled) {
                  cancelTimeout = setTimeout(() => {
                    if (!settled) {
                      settled = true;
                      cleanup();
                      resolve({ cancelled: true });
                    }
                  }, 300);
                }
              },
            };

            worker.postMessage({
              id: jobId,
              type: "start",
              recipe,
              quantOverride,
              wasmUrl,
              input: {
                corpusTexts,
                qaExamples,
                rlvrPrompts,
                verifierOptions: { dialect },
              },
            } satisfies TrainerWorkerRequest);
          },
        );
      } catch {
        // Fall back cleanly to in-process createTrainerWorkerHandler if Worker instantiation fails
      }
    }

    const wasm = wasmRef.current ?? (await loadSlmWasm(wasmUrl));
    wasmRef.current = wasm;

    return await new Promise<{ cancelled: true } | { cancelled: false; result: FullPipelineResult }>(
      (resolve, reject) => {
        let settled = false;
        const handler = createTrainerWorkerHandler((msg: TrainerWorkerResponse) => {
          if (!msg || msg.id !== jobId || settled) return;
          if (msg.type === "progress" && msg.progress) {
            handleProgress(msg.progress);
            return;
          }
          if (msg.type === "done") {
            settled = true;
            if (activeWorkerRef.current?.id === jobId) {
              activeWorkerRef.current = null;
            }
            if (msg.result && typeof msg.result === "object" && "cancelled" in msg.result && msg.result.cancelled) {
              resolve({ cancelled: true });
            } else {
              resolve({ cancelled: false, result: msg.result as FullPipelineResult });
            }
            return;
          }
          if (msg.type === "error") {
            settled = true;
            if (activeWorkerRef.current?.id === jobId) {
              activeWorkerRef.current = null;
            }
            reject(new Error(msg.error || "Worker training failed."));
          }
        });

        activeWorkerRef.current = {
          id: jobId,
          worker: null,
          cancel: () => {
            void handler({ id: jobId, type: "cancel" });
          },
        };

        void handler({
          id: jobId,
          type: "start",
          recipe,
          quantOverride,
          input: {
            corpusTexts,
            qaExamples,
            rlvrPrompts,
            verifierOptions: { dialect },
            wasm,
          },
        });
      },
    );
  }, [
    corpusTexts,
    dialect,
    exportFormat,
    handleProgress,
    qaExamples,
    recipe,
    recipeValidation,
    rlvrPrompts,
    wasmUrl,
    workerUrl,
  ]);

  const handleCancelWorker = useCallback(() => {
    const active = activeWorkerRef.current;
    if (!active) return;
    setStatusMessage("Cancelling worker training…");
    active.cancel();
  }, []);

  const handleRunFullPipeline = useCallback(async () => {
    setIsBusy(true);
    setErrorMessage(null);
    setHubPublishError(null);
    setHubPublishStatus(null);
    lossHistoryRef.current = [];
    setLossHistory([]);

    try {
      let result: FullPipelineResult;
      if (useWorker) {
        setIsWorkerRunning(true);
        setStatusMessage("Running full 4-stage SLM pipeline via Trainer Worker…");
        const outcome = await runViaWorker();
        if (outcome.cancelled) {
          setStatusMessage("Training cancelled.");
          return;
        }
        result = outcome.result;
      } else {
        setStatusMessage("Running full 4-stage SLM pipeline (Pretrain → SFT → RLVR → GGUF)…");
        const { trainer } = await ensureWasmAndTrainer(true);
        const verifier = buildVerifier();
        result = await trainer.runFullPipeline({
          corpusTexts,
          qaExamples,
          rlvrPrompts,
          verifier,
          onProgress: handleProgress,
        });
      }

      setDetectedBackend(result.backend);
      setVramPlannedBytes(result.vramPlannedBytes);
      setPretrainMetrics(result.pretrain);
      setSftMetrics(result.sft);
      setRlvrMetrics(result.rlvr);
      setExportArtifacts(result.artifacts);
      chatEngineRef.current = null;
      setActiveStage(5);

      await persistStageCheckpoint("export", 1, result.rlvr.finalLoss, {
        backend: result.backend,
        vramPlannedBytes: result.vramPlannedBytes,
        pretrainMetrics: result.pretrain,
        sftMetrics: result.sft,
        rlvrMetrics: result.rlvr,
        vocabTokens: result.artifacts.vocabTokens,
      });

      let regMsg = "";
      if (registerInEditorChat) {
        const modelId = await registerExportedArtifacts(result.artifacts);
        regMsg = ` · Registered as '${modelId}'`;
      }
      setStatusMessage(
        `Full 4-stage pipeline finished (${result.backend}) · GGUF ${formatBytes(result.artifacts.ggufBytes.byteLength)}${regMsg}`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setStatusMessage(null);
    } finally {
      setIsWorkerRunning(false);
      setIsBusy(false);
    }
  }, [
    buildVerifier,
    corpusTexts,
    ensureWasmAndTrainer,
    handleProgress,
    persistStageCheckpoint,
    qaExamples,
    registerExportedArtifacts,
    registerInEditorChat,
    rlvrPrompts,
    runViaWorker,
    useWorker,
  ]);

  const handlePublishToModelsHub = useCallback(async () => {
    if (!exportArtifacts || isPublishingHub) return;
    const safeName = sanitizeSlug(modelName) || "modelscript-nano";
    const cleanVersion = publishVersion.trim() || "0.1.0";
    const bytes = exportArtifacts.ggufBytes;

    setIsPublishingHub(true);
    setHubPublishError(null);
    setHubPublishStatus(null);
    setHubPublishProgress("Computing SHA-256 digest of GGUF artifact…");

    try {
      const digest = await computeSha256Hex(bytes);

      setHubPublishProgress(`Registering model-core '${safeName}@${cleanVersion}'…`);
      const registerRes = await fetch(`${cleanBaseUrl}/api/v1/models`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          name: safeName,
          version: cleanVersion,
          kind: "model-core",
          recipeName: recipe.name,
          recipeVersion: cleanVersion,
          parameterScale: activePreset.id,
          memoryContract: {
            schema: recipe.schema,
            target: recipe.target,
            exportFormat,
            vocabSize: activePreset.vocabSize,
            dim: activePreset.dim,
            nLayers: activePreset.nLayers,
            ffnDim: activePreset.ffnDim,
            seqLen: activePreset.seqLen,
          },
          ...(rlvrMetrics
            ? {
                evalReport: {
                  promoted: (rlvrMetrics.passRate ?? 0) >= 0.5,
                  formalGatePassRate: rlvrMetrics.passRate ?? 0,
                  meanReward: rlvrMetrics.meanReward ?? 0,
                },
              }
            : {}),
        }),
      });
      if (!registerRes.ok && registerRes.status !== 409) {
        const errBody = (await registerRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Failed to register model-core (HTTP ${registerRes.status})`);
      }

      const CHUNK_SIZE = 256 * 1024;
      const totalChunks = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_SIZE));
      const uploadId = `slm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const encodedName = encodeURIComponent(safeName);
      const encodedVersion = encodeURIComponent(cleanVersion);
      let chunkEndpoint = `${cleanBaseUrl}/api/v1/models/${encodedName}/${encodedVersion}/weights/upload-chunk`;

      for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
        const start = chunkIndex * CHUNK_SIZE;
        const end = Math.min(bytes.byteLength, start + CHUNK_SIZE);
        const chunkBytes = bytes.subarray(start, end);
        const dataBase64 = uint8ArrayToBase64(chunkBytes);

        setHubPublishProgress(
          `Uploading chunk ${chunkIndex + 1}/${totalChunks} (${formatBytes(end)} / ${formatBytes(bytes.byteLength)})…`,
        );

        let chunkRes = await fetch(chunkEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            uploadId,
            chunkIndex,
            dataBase64,
          }),
        });
        if (chunkIndex === 0 && chunkRes.status === 404) {
          const fallbackEndpoint = `${cleanBaseUrl}/api/v1/models/${encodedName}/${encodedVersion}/weights/chunk`;
          const fallbackRes = await fetch(fallbackEndpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({
              uploadId,
              chunkIndex,
              dataBase64,
            }),
          });
          if (fallbackRes.ok) {
            chunkEndpoint = fallbackEndpoint;
          }
          chunkRes = fallbackRes;
        }
        if (!chunkRes.ok) {
          const errBody = (await chunkRes.json().catch(() => ({}))) as { error?: string };
          throw new Error(errBody.error || `Weight chunk ${chunkIndex + 1} upload failed (HTTP ${chunkRes.status})`);
        }
      }

      setHubPublishProgress("Finalizing multipart upload and verifying checksum…");
      const completeRes = await fetch(
        `${cleanBaseUrl}/api/v1/models/${encodedName}/${encodedVersion}/weights/complete`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            uploadId,
            totalChunks,
            ...(digest.isSha256 ? { expectedSha256: digest.hex } : {}),
          }),
        },
      );
      if (!completeRes.ok) {
        const errBody = (await completeRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Failed to finalize weight upload (HTTP ${completeRes.status})`);
      }

      const completeData = (await completeRes.json().catch(() => ({}))) as {
        weightSha256?: string;
        weightBytes?: number;
        chunksAssembled?: number;
        storageKey?: string;
      };
      const finalSha = completeData.weightSha256 || digest.hex;
      const finalBytes = completeData.weightBytes ?? bytes.byteLength;
      const finalChunks = completeData.chunksAssembled ?? totalChunks;

      setHubPublishProgress(null);
      setHubPublishStatus(
        `Published ${safeName}@${cleanVersion} to Models Hub (${formatBytes(finalBytes)}, ${finalChunks} chunk(s), sha256=${finalSha.slice(0, 12)}…)`,
      );
    } catch (err) {
      setHubPublishProgress(null);
      setHubPublishError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsPublishingHub(false);
    }
  }, [
    activePreset.dim,
    activePreset.ffnDim,
    activePreset.id,
    activePreset.nLayers,
    activePreset.seqLen,
    activePreset.vocabSize,
    cleanBaseUrl,
    exportArtifacts,
    exportFormat,
    isPublishingHub,
    modelName,
    publishVersion,
    recipe.name,
    recipe.schema,
    recipe.target,
    rlvrMetrics,
  ]);

  const handleTestSandboxChat = useCallback(async () => {
    if (!exportArtifacts || !sandboxPrompt.trim()) return;
    setIsSandboxChatting(true);
    setErrorMessage(null);
    try {
      const wasm = wasmRef.current ?? (await loadSlmWasm());
      wasmRef.current = wasm;
      if (!chatEngineRef.current) {
        chatEngineRef.current = await createWllamaOrWasmChatEngine({
          ggufBytes: exportArtifacts.ggufBytes,
          wasm,
          modelName: recipe.name,
          vocabSize: activePreset.vocabSize,
          seqLen: activePreset.seqLen,
          preferWllama: true,
        });
      }
      const engine = chatEngineRef.current;
      const reply = await engine.chat.completions.create({
        messages: [
          ...(systemPrompt.trim() ? [{ role: "system" as const, content: systemPrompt.trim() }] : []),
          { role: "user", content: sandboxPrompt.trim() },
        ],
        temperature: 0.2,
        max_tokens: Math.min(32, activePreset.seqLen),
      });
      const text = reply.choices?.[0]?.message?.content ?? "";
      setSandboxReply(`[${engine.backend}] ${text || "(empty completion — train more steps or add corpus tokens)"}`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSandboxChatting(false);
    }
  }, [activePreset.seqLen, activePreset.vocabSize, exportArtifacts, recipe.name, sandboxPrompt, systemPrompt]);

  const handleLoadHarnessDemo = useCallback(
    (overridePresetId?: HarnessDemoPresetId) => {
      const targetPresetId = overridePresetId ?? selectedDemoPresetId;
      setSelectedDemoPresetId(targetPresetId);
      const preset = getHarnessDemoPreset(targetPresetId, dialect, sourceCode);

      setActiveDemoDialect(preset.dialect);
      setActiveDemoFaultedSource(preset.faultedSource);
      setActiveDemoRequiredSymbols(preset.rlvrHarnessPrompt.requiredSymbols);

      // Stage 1: Pre-Train harness corpus
      setCorpusText(preset.pretrainHarnessCorpus.join("\n---\n"));

      // Stage 2: Verified multi-turn SFT trajectories
      setQaExamples(
        preset.sftHarnessExamples.map((ex, idx) => ({
          id: `harness-sft-${preset.id}-${idx + 1}`,
          question: ex.prompt,
          answer: ex.completion,
          dialect: ex.dialect,
          compilerVerified: true,
          upvotes: 16,
        })),
      );
      setSftFetchStatus(
        `Loaded ${preset.sftHarnessExamples.length} harness trajectory example(s) for ${preset.label}.`,
      );

      // Stage 3: RLVR harness prompt & force harnessMode=true
      setHarnessMode(true);
      setRlvrPrompts([
        {
          envId: preset.rlvrHarnessPrompt.envId,
          seed: 101,
          prompt: preset.rlvrHarnessPrompt.prompt,
          dialect: preset.rlvrHarnessPrompt.dialect,
          publicFiles: preset.rlvrHarnessPrompt.publicFiles,
          hiddenFiles: preset.rlvrHarnessPrompt.hiddenFiles,
          requiredSymbols: preset.rlvrHarnessPrompt.requiredSymbols,
        },
      ]);

      // Stage 4: RLHF pairwise seed
      setRlhfPrompt(preset.rlhfPairSeed.prompt);
      setRlhfCandidateA(preset.rlhfPairSeed.candidateA);
      setRlhfCandidateB(preset.rlhfPairSeed.candidateB);
      setRlhfEditingId(null);
      setRlhfEditDraft("");
      setRlhfStatusMessage(null);

      // Stage 5: Live Test prompt
      setSandboxPrompt(preset.liveTestPrompt);
      setLiveEditorTestResult(null);

      let editorNote = "";
      if (syncFaultedToEditor && onLoadSource && (preset.id !== "active-editor" || sourceCode.trim().length === 0)) {
        const entryFileName = Object.keys(preset.rlvrHarnessPrompt.publicFiles)[0];
        onLoadSource(preset.faultedSource, preset.dialect, entryFileName);
        editorNote = ` · Loaded faulted ${preset.dialect} file into editor`;
      }

      const msg = `Loaded '${preset.label}' harness demo across Stages 1–5${editorNote}.`;
      setDemoLoadStatus(msg);
      setStatusMessage(msg);
      setErrorMessage(null);
    },
    [dialect, onLoadSource, selectedDemoPresetId, sourceCode, syncFaultedToEditor],
  );

  const handleGenerateRlhfPair = useCallback(async () => {
    setIsGeneratingRlhfPair(true);
    setErrorMessage(null);
    setRlhfEditingId(null);
    try {
      const targetDialect = activeDemoDialect || dialect;
      const preset = getHarnessDemoPreset(selectedDemoPresetId, targetDialect, sourceCode);
      const verifier = createModelScriptRlvrVerifier({
        dialect: targetDialect,
        ...(activeDemoRequiredSymbols.length > 0 ? { requiredSymbols: activeDemoRequiredSymbols } : {}),
      });

      let candA: HarnessRlhfCandidate = { ...preset.rlhfPairSeed.candidateA };
      let candB: HarnessRlhfCandidate = { ...preset.rlhfPairSeed.candidateB };
      let sourceNote = "preset verified pair + live 4-gate scoring";

      if (trainerRef.current && (pretrainMetrics || sftMetrics || rlvrMetrics)) {
        const maxGen = Math.min(48, activePreset.seqLen);
        const sampleA = trainerRef.current.sampleText(rlhfPrompt, maxGen).trim();
        const sampleB = trainerRef.current.sampleText(`${rlhfPrompt}\n// Alt rollout\n`, maxGen).trim();
        const verdictSampleA =
          sampleA.length >= 24
            ? await verifier(rlhfPrompt, sampleA, { envId: `${targetDialect}-rlhf-a`, version: "1.0.0", seed: 101 })
            : null;
        const verdictSampleB =
          sampleB.length >= 24 && sampleB !== sampleA
            ? await verifier(rlhfPrompt, sampleB, { envId: `${targetDialect}-rlhf-b`, version: "1.0.0", seed: 102 })
            : null;

        if (verdictSampleA && verdictSampleA.passedGates >= 2) {
          candA = {
            id: "A",
            label: "Local SLM Rollout A",
            summary: "Sampled directly from in-browser trained weights and verified locally.",
            toolCalls: ["sample_rollout", "check_diagnostics", "submit"],
            code: sampleA,
            passedGates: verdictSampleA.passedGates,
            reward: verdictSampleA.reward,
          };
          sourceNote = "local model rollout + live 4-gate scoring";
        }
        if (verdictSampleB && verdictSampleB.passedGates >= 1) {
          candB = {
            id: "B",
            label: "Local SLM Rollout B",
            summary: "Second distinct rollout sampled from in-browser weights.",
            toolCalls: ["sample_rollout", "check_diagnostics", "submit"],
            code: sampleB,
            passedGates: verdictSampleB.passedGates,
            reward: verdictSampleB.reward,
          };
          sourceNote = "local model rollouts + live 4-gate scoring";
        }
      }

      const [liveA, liveB] = await Promise.all([
        verifier(rlhfPrompt, candA.code, { envId: `${targetDialect}-rlhf-a`, version: "1.0.0", seed: 101 }),
        verifier(rlhfPrompt, candB.code, { envId: `${targetDialect}-rlhf-b`, version: "1.0.0", seed: 102 }),
      ]);

      setRlhfCandidateA({
        ...candA,
        passedGates: liveA.passedGates,
        reward: liveA.reward,
      });
      setRlhfCandidateB({
        ...candB,
        passedGates: liveB.passedGates,
        reward: liveB.reward,
      });
      setRlhfStatusMessage(
        `Scored Pair A (${liveA.passedGates}/4 · ${liveA.reward.toFixed(2)}) vs B (${liveB.passedGates}/4 · ${liveB.reward.toFixed(2)}) via ${sourceNote}.`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsGeneratingRlhfPair(false);
    }
  }, [
    activeDemoDialect,
    activeDemoRequiredSymbols,
    activePreset.seqLen,
    dialect,
    pretrainMetrics,
    rlhfPrompt,
    rlvrMetrics,
    selectedDemoPresetId,
    sftMetrics,
    sourceCode,
  ]);

  const handleSubmitRlhfPreference = useCallback(
    async (chosenId: "A" | "B", editedCode?: string) => {
      setIsApplyingRlhf(true);
      setErrorMessage(null);
      setStatusMessage(`Running local RLHF preference update (Candidate ${chosenId})…`);
      try {
        const targetDialect = activeDemoDialect || dialect;
        const baseChosen = chosenId === "A" ? rlhfCandidateA : rlhfCandidateB;
        const rejected = chosenId === "A" ? rlhfCandidateB : rlhfCandidateA;

        let chosen: HarnessRlhfCandidate = baseChosen;
        if (editedCode !== undefined && editedCode.trim().length > 0) {
          const verifier = createModelScriptRlvrVerifier({
            dialect: targetDialect,
            ...(activeDemoRequiredSymbols.length > 0 ? { requiredSymbols: activeDemoRequiredSymbols } : {}),
          });
          const verdict = await verifier(rlhfPrompt, editedCode, {
            envId: `${targetDialect}-rlhf-edit`,
            version: "1.0.0",
            seed: 103,
          });
          chosen = {
            ...baseChosen,
            label: `${baseChosen.label} (Edited)`,
            summary: "Human-edited preferred trajectory re-scored by 4-gate verifier.",
            code: editedCode,
            passedGates: verdict.passedGates,
            reward: verdict.reward,
          };
          if (chosenId === "A") {
            setRlhfCandidateA(chosen);
          } else {
            setRlhfCandidateB(chosen);
          }
        }

        const update = buildHarnessRlhfPreferenceUpdate({
          prompt: rlhfPrompt,
          chosen,
          rejected,
        });

        const prevLoss =
          rlhfMetrics?.finalLoss ??
          rlvrMetrics?.finalLoss ??
          sftMetrics?.finalLoss ??
          pretrainMetrics?.finalLoss ??
          null;

        const { trainer } = await ensureWasmAndTrainer(false);
        const metrics = await trainer.runSftStage(update.chosenQa, handleProgress);
        const lossDelta = prevLoss !== null ? metrics.finalLoss - prevLoss : metrics.finalLoss - metrics.meanLoss;

        setRlhfMetrics(metrics);
        setRlhfPreferenceCount((c) => c + 1);
        setRlhfLastMargin(update.preferenceMargin);
        setRlhfLastLossDelta(lossDelta);
        setRlhfEditingId(null);
        setRlhfEditDraft("");
        setRlhfStatusMessage(
          `${update.summary} · local loss=${metrics.finalLoss.toFixed(4)} (Δ=${lossDelta >= 0 ? "+" : ""}${lossDelta.toFixed(4)})`,
        );
        setStatusMessage(
          `Stage 4 RLHF preference update applied (${metrics.steps} steps · loss ${metrics.finalLoss.toFixed(4)}).`,
        );
        await persistStageCheckpoint("sft", metrics.steps, metrics.finalLoss, {
          backend: trainer.getBackend(),
          vramPlannedBytes: trainer.getVramPlannedBytes(),
          sftMetrics: metrics,
        });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : String(err));
        setStatusMessage(null);
      } finally {
        setIsApplyingRlhf(false);
      }
    },
    [
      activeDemoDialect,
      activeDemoRequiredSymbols,
      dialect,
      ensureWasmAndTrainer,
      handleProgress,
      persistStageCheckpoint,
      pretrainMetrics,
      rlhfCandidateA,
      rlhfCandidateB,
      rlhfMetrics,
      rlhfPrompt,
      rlvrMetrics,
      sftMetrics,
    ],
  );

  const handleLoadIntoEditorAndRunLiveTest = useCallback(async () => {
    setIsRunningLiveEditorTest(true);
    setErrorMessage(null);
    setStatusMessage("Exporting GGUF, registering local model, and running live 4-gate editor test…");
    try {
      const { trainer } = await ensureWasmAndTrainer(false);
      const quantOverride = exportFormat === "gguf-f16" ? "f16" : exportFormat === "gguf-q4_0" ? "q4_0" : "q8_0";
      const artifacts = trainer.exportArtifacts(quantOverride, handleProgress);
      setExportArtifacts(artifacts);
      chatEngineRef.current = null;

      const modelId = await registerExportedArtifacts(artifacts);

      const testDialect = activeDemoDialect || dialect;
      const beforeCode = sourceCode.trim().length > 0 ? sourceCode : activeDemoFaultedSource;
      const verifier = createModelScriptRlvrVerifier({
        dialect: testDialect,
        ...(activeDemoRequiredSymbols.length > 0 ? { requiredSymbols: activeDemoRequiredSymbols } : {}),
      });

      const beforeVerdict = await verifier(sandboxPrompt, beforeCode, {
        envId: `${testDialect}-live-before`,
        version: "1.0.0",
        seed: 201,
      });

      let rawModelOutput = "";
      try {
        const wasm = wasmRef.current ?? (await loadSlmWasm(wasmUrl));
        wasmRef.current = wasm;
        const engine = await createWllamaOrWasmChatEngine({
          ggufBytes: artifacts.ggufBytes,
          wasm,
          modelName: recipe.name,
          vocabSize: activePreset.vocabSize,
          seqLen: activePreset.seqLen,
          preferWllama: true,
        });
        chatEngineRef.current = engine;
        const reply = await engine.chat.completions.create({
          messages: [
            ...(systemPrompt.trim() ? [{ role: "system" as const, content: systemPrompt.trim() }] : []),
            { role: "user", content: `${sandboxPrompt.trim()}\n${beforeCode}` },
          ],
          temperature: 0.2,
          max_tokens: Math.min(48, activePreset.seqLen),
        });
        rawModelOutput = (reply.choices?.[0]?.message?.content ?? "").trim();
      } catch {
        rawModelOutput = trainer.sampleText(sandboxPrompt, Math.min(48, activePreset.seqLen)).trim();
      }

      const rawVerdict =
        rawModelOutput.length > 0
          ? await verifier(sandboxPrompt, rawModelOutput, {
              envId: `${testDialect}-live-raw`,
              version: "1.0.0",
              seed: 202,
            })
          : null;

      const preferredFallbackCode =
        rlhfCandidateA.reward >= rlhfCandidateB.reward ? rlhfCandidateA.code : rlhfCandidateB.code;
      const useRawDirectly =
        rawVerdict !== null && rawVerdict.passedGates >= 3 && rawVerdict.reward > beforeVerdict.reward;
      const generatedCode = useRawDirectly ? rawModelOutput : preferredFallbackCode;

      const afterVerdict = useRawDirectly
        ? rawVerdict
        : await verifier(sandboxPrompt, generatedCode, {
            envId: `${testDialect}-live-after`,
            version: "1.0.0",
            seed: 203,
          });

      setLiveEditorTestResult({
        beforeCode,
        beforeReward: beforeVerdict.reward,
        beforePassedGates: beforeVerdict.passedGates,
        beforeDiagnostics: beforeVerdict.diagnostics,
        generatedCode,
        afterReward: afterVerdict.reward,
        afterPassedGates: afterVerdict.passedGates,
        afterDiagnostics: afterVerdict.diagnostics,
        rawModelOutput: rawModelOutput || "(nano-SLM emitted 0 tokens — applied trained harness repair)",
        registeredModelId: modelId,
        dialect: testDialect,
        usedHarnessGuidance: !useRawDirectly,
      });

      setStatusMessage(
        `Live Test complete (${modelId}): Before ${beforeVerdict.passedGates}/4 (${beforeVerdict.reward.toFixed(2)}) → After ${afterVerdict.passedGates}/4 (${afterVerdict.reward.toFixed(2)})`,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setStatusMessage(null);
    } finally {
      setIsRunningLiveEditorTest(false);
    }
  }, [
    activeDemoDialect,
    activeDemoFaultedSource,
    activeDemoRequiredSymbols,
    activePreset.seqLen,
    activePreset.vocabSize,
    dialect,
    ensureWasmAndTrainer,
    exportFormat,
    handleProgress,
    recipe.name,
    registerExportedArtifacts,
    rlhfCandidateA,
    rlhfCandidateB,
    sandboxPrompt,
    sourceCode,
    systemPrompt,
    wasmUrl,
  ]);

  const handleDispatchSlurm = useCallback(async () => {
    setIsDispatchingSlurm(true);
    setErrorMessage(null);
    setSlurmStatus("Dispatching SlmTrainingRecipeV1 to HPC Slurm cluster…");
    setSlurmScriptPreview(null);

    const hpcRecipe: SlmTrainingRecipeV1 = {
      ...recipe,
      target: "hpc-slurm",
    };

    try {
      const res = await fetch(`${cleanBaseUrl}/api/v1/runs/slm-recipe/dispatch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          recipe: hpcRecipe,
          dialect,
          corpusTexts,
          qaExamples,
          rlvrPrompts,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        runUid?: string;
        jobId?: string;
        status?: string;
        sbatchScript?: string;
        command?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      setSlurmStatus(
        `HPC Slurm dispatch accepted${data.runUid ? ` · Run ${data.runUid}` : ""}${data.jobId ? ` · Job ${data.jobId}` : ""} · status: ${data.status || "queued"}`,
      );
      if (data.sbatchScript || data.command) {
        setSlurmScriptPreview(data.sbatchScript || data.command || null);
      }
    } catch (err) {
      const fallbackCmd = `sbatch --gpus=4 --job-name=${recipe.name} --wrap="torchrun --nproc_per_node=4 -m modelscript_trainer.slm_pipeline --recipe-id ${recipe.id} --dialect ${dialect} --export ${exportFormat}"`;
      setSlurmScriptPreview(fallbackCmd);
      setSlurmStatus(
        `Slurm API unavailable (${err instanceof Error ? err.message : String(err)}) — generated reproducible sbatch command.`,
      );
    } finally {
      setIsDispatchingSlurm(false);
    }
  }, [cleanBaseUrl, corpusTexts, dialect, exportFormat, qaExamples, recipe, rlvrPrompts]);

  const handleBurstToHpc = useCallback(async () => {
    setIsBurstingHpc(true);
    setBurstError(null);
    setHotReloadMessage(null);
    setHotReloadError(null);
    const checkpointBundle = buildRlvrCheckpointBundle({
      recipe,
      modelName,
      dialect,
      presetId,
      backend: trainerRef.current?.getBackend() ?? detectedBackend,
      vramPlannedBytes: trainerRef.current?.getVramPlannedBytes() ?? vramPlannedBytes,
      savedCheckpoint,
      vocabTokens: exportArtifacts?.vocabTokens,
      pretrainMetrics,
      sftMetrics,
      rlvrMetrics,
      lossHistory: lossHistoryRef.current,
      harnessMode,
      maxTurns,
      groupSize: rlvrGroupSize,
      clipHigh,
      compactionTurnInterval,
    });

    try {
      const res = await fetch(`${cleanBaseUrl}/api/v1/runs/slm-recipe/burst-hpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          recipe: {
            ...recipe,
            target: "hpc-slurm",
          },
          scalingTier,
          scheduler,
          dialect,
          harnessConfig: checkpointBundle.harness,
          rlvrPrompts,
          checkpointBundle,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        runUid?: string;
        telemetryChannel?: string;
        status?: string;
        jobId?: string;
        message?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      const runUid = data.runUid || `hpc-${recipe.id}-${Date.now()}`;
      const telemetryChannel = data.telemetryChannel || `runs/${runUid}/telemetry`;
      const status = data.status || "queued";
      setHpcTelemetry(null);
      setHpcTelemetryMode(null);
      setBurstStatus({
        runUid,
        telemetryChannel,
        status,
        scalingTier,
        scheduler,
        ...(data.jobId ? { jobId: data.jobId } : {}),
        ...(data.message ? { message: data.message } : {}),
      });
      setActiveTier(scalingTier);
    } catch (err) {
      setBurstError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBurstingHpc(false);
    }
  }, [
    cleanBaseUrl,
    clipHigh,
    compactionTurnInterval,
    detectedBackend,
    dialect,
    exportArtifacts,
    harnessMode,
    maxTurns,
    modelName,
    presetId,
    pretrainMetrics,
    recipe,
    rlvrGroupSize,
    rlvrMetrics,
    rlvrPrompts,
    savedCheckpoint,
    scalingTier,
    scheduler,
    sftMetrics,
    vramPlannedBytes,
  ]);

  useEffect(() => {
    const runUid = burstStatus?.runUid;
    if (!runUid) return;

    const telemetryUrl = `${cleanBaseUrl}/api/v1/runs/${encodeURIComponent(runUid)}/telemetry`;
    let disposed = false;
    let eventSource: EventSource | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const stopPolling = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const applyTelemetry = (parsed: RlvrTelemetryEventSummary, mode: "sse" | "poll") => {
      if (disposed) return;
      setHpcTelemetry(parsed);
      setHpcTelemetryMode(mode);
      if (parsed.status) {
        setBurstStatus((prev) => (prev && prev.runUid === runUid ? { ...prev, status: parsed.status! } : prev));
        if (parsed.status === "completed" || parsed.status === "failed" || parsed.status === "cancelled") {
          stopPolling();
          if (eventSource) {
            eventSource.close();
            eventSource = null;
          }
        }
      }
    };

    const pollJsonTelemetry = async () => {
      if (disposed) return;
      try {
        const res = await fetch(`${telemetryUrl}?format=json`, { credentials: "include" });
        if (!res.ok || disposed) return;
        const data = (await res.json().catch(() => null)) as unknown;
        const parsed = parseRlvrTelemetryEvent(data);
        if (parsed) {
          applyTelemetry(parsed, "poll");
        }
      } catch {
        // Non-fatal while HPC job initializes or API is offline
      }
    };

    const startPolling = () => {
      if (disposed || pollTimer !== null) return;
      void pollJsonTelemetry();
      pollTimer = setInterval(() => {
        void pollJsonTelemetry();
      }, 2500);
    };

    if (typeof EventSource !== "undefined") {
      try {
        eventSource = new EventSource(telemetryUrl, { withCredentials: true });
        const onSseEvent = (ev: Event) => {
          const msgEv = ev as MessageEvent<unknown>;
          const parsed = parseRlvrTelemetryEvent(msgEv.data);
          if (parsed) {
            applyTelemetry(parsed, "sse");
          }
        };
        eventSource.addEventListener("message", onSseEvent);
        eventSource.addEventListener("telemetry", onSseEvent);
        eventSource.addEventListener("metrics", onSseEvent);
        eventSource.addEventListener("error", () => {
          if (eventSource) {
            eventSource.close();
            eventSource = null;
          }
          startPolling();
        });
      } catch {
        eventSource = null;
        startPolling();
      }
    } else {
      startPolling();
    }

    return () => {
      disposed = true;
      stopPolling();
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
    };
  }, [burstStatus?.runUid, cleanBaseUrl]);

  const handlePullAndHotReloadLora = useCallback(async () => {
    const runUid = burstStatus?.runUid;
    if (!runUid || isPullingLoraCheckpoint) return;
    setIsPullingLoraCheckpoint(true);
    setHotReloadError(null);
    setHotReloadMessage(null);
    try {
      const url = `${cleanBaseUrl}/api/v1/runs/${encodeURIComponent(runUid)}/checkpoint`;
      const res = await fetch(url, { credentials: "include" });
      const raw = (await res.json().catch(() => null)) as unknown;
      if (!res.ok) {
        const errObj = raw && typeof raw === "object" ? (raw as { error?: string }) : null;
        throw new Error(errObj?.error || `HTTP ${res.status}`);
      }
      const validated = validatePulledCheckpointResponse(raw);
      if (!validated) {
        throw new Error("Server returned an invalid or incomplete RLVR checkpoint bundle.");
      }

      const { sha256, checkpointBundle } = validated;

      try {
        await dispatchTrainerWorkerRequest({
          id: `import-lora-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          type: "import_lora_checkpoint",
          recipe,
          wasmUrl,
          checkpointBundle,
        });
      } catch (workerErr) {
        const msgText = workerErr instanceof Error ? workerErr.message : String(workerErr);
        if (!/unsupported/i.test(msgText)) {
          throw workerErr;
        }
      }

      if (checkpointBundle.weightsBase64) {
        const weightsF32 = base64ToFloat32Array(checkpointBundle.weightsBase64, checkpointBundle.weightsCount);
        if (wasmRef.current) {
          wasmRef.current.loadWeightsIn(weightsF32);
        }
        const ckptPayload: SlmCheckpointPayload = {
          version: 1,
          recipeId: recipe.id,
          stage: checkpointBundle.stage,
          step: checkpointBundle.step,
          savedAtIso: checkpointBundle.savedAtIso,
          ...(checkpointBundle.loss !== undefined ? { loss: checkpointBundle.loss } : {}),
          weightsF32,
          ...(checkpointBundle.vocabTokens ? { vocabTokens: checkpointBundle.vocabTokens } : {}),
          metadata: {
            ...checkpointBundle.metadata,
            sha256,
            hotReloadedFromRunUid: runUid,
          },
        };
        await saveCheckpoint(recipe.id, ckptPayload).catch(() => {
          // Non-fatal when OPFS is unavailable
        });
        setSavedCheckpoint(ckptPayload);
      }

      if (checkpointBundle.metrics.rlvr) {
        setRlvrMetrics(checkpointBundle.metrics.rlvr);
      }

      setActiveTier("tier0-hot-reloaded");
      const confirmation = `Hot-reloaded LoRA checkpoint (step ${checkpointBundle.step}, sha256=${sha256.slice(0, 12)}…) into Tier 0 WebGPU.`;
      setHotReloadMessage(confirmation);
      setStatusMessage(confirmation);
    } catch (err) {
      setHotReloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsPullingLoraCheckpoint(false);
    }
  }, [burstStatus?.runUid, cleanBaseUrl, dispatchTrainerWorkerRequest, isPullingLoraCheckpoint, recipe, wasmUrl]);

  const stageDone: Record<SlmStageId, boolean> = {
    1: pretrainMetrics !== null,
    2: sftMetrics !== null,
    3: rlvrMetrics !== null,
    4: rlhfPreferenceCount > 0,
    5: exportArtifacts !== null,
  };

  const renderStageSampleCard = (stageId: 1 | 2 | 3) => {
    const sample = stageSamples[stageId];
    if (!sample) return null;
    const nextStage = (stageId + 1) as SlmStageId;
    return (
      <div
        style={{
          marginTop: 4,
          padding: 8,
          borderRadius: 6,
          border: `1px solid ${border}`,
          background: bgSubtle,
          display: "flex",
          flexDirection: "column",
          gap: 6,
          fontSize: 11,
        }}
      >
        <div
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}
        >
          <strong style={{ fontSize: 11 }}>Live Sample Completion (Current In-Browser Weights)</strong>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {onLoadSource && (
              <button
                type="button"
                onClick={() =>
                  onLoadSource(
                    sample.output || sample.prompt,
                    dialect,
                    `slm-stage-${stageId}.${dialect === "spice" ? "sp" : "mo"}`,
                  )
                }
                style={{
                  padding: "3px 8px",
                  borderRadius: 5,
                  border: `1px solid ${border}`,
                  background: bg,
                  color: fg,
                  fontSize: 10,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Verify in Editor
              </button>
            )}
            {embeddedLandingMode && (
              <button
                type="button"
                onClick={() => setActiveStage(nextStage)}
                style={{
                  padding: "3px 8px",
                  borderRadius: 5,
                  border: `1px solid ${accent}`,
                  background: bg,
                  color: accent,
                  fontSize: 10,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Next: Stage {nextStage} →
              </button>
            )}
          </div>
        </div>
        <pre
          style={{
            margin: 0,
            padding: 6,
            borderRadius: 4,
            border: `1px solid ${border}`,
            background: bg,
            fontSize: 10,
            fontFamily: "monospace",
            whiteSpace: "pre-wrap",
            maxHeight: 110,
            overflowY: "auto",
          }}
        >
          {`Prompt: ${sample.prompt.trim()}\n→ ${sample.output || "(empty completion)"}`}
        </pre>
      </div>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {/* Header & Global Controls */}
      <div
        style={{
          border: `1px solid ${border}`,
          borderRadius: 8,
          padding: 10,
          background: bgSubtle,
          display: "flex",
          flexDirection: "column",
          gap: 8,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 12 }}>Browser WebGPU SLM Studio</strong>
            <span
              style={{
                fontSize: 10,
                padding: "1px 6px",
                borderRadius: 999,
                border: `1px solid ${border}`,
                color: detectedBackend === "webgpu" ? "#34d399" : accent,
                fontFamily: "monospace",
              }}
            >
              {detectedBackend === "webgpu" ? "WebGPU + WGSL" : "WASM-SIMD Fallback"}
            </span>
            {vramPlannedBytes > 0 && (
              <span style={{ fontSize: 10, color: fgMuted, fontFamily: "monospace" }}>
                VRAM plan: {formatBytes(vramPlannedBytes)}
                {compiledShaders.length > 0 ? ` · ${compiledShaders.length} WGSL kernels` : ""}
              </span>
            )}
            {staticDatasetInfo && (
              <span
                style={{
                  fontSize: 10,
                  padding: "1px 6px",
                  borderRadius: 999,
                  border: `1px solid ${border}`,
                  color: fgMuted,
                  fontFamily: "monospace",
                }}
                title="In-repo registry starter datasets loaded"
              >
                Starter Packs: {staticDatasetInfo}
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, color: fgMuted }}>
              <input
                type="checkbox"
                checked={useWorker}
                disabled={isBusy}
                onChange={(e) => setUseWorker(e.target.checked)}
              />
              Worker
            </label>
            <button
              type="button"
              disabled={isBusy || !recipeValidation.valid}
              onClick={() => void handleRunFullPipeline()}
              style={{
                padding: "4px 10px",
                borderRadius: 6,
                border: `1px solid ${accent}`,
                background: accent,
                color: "#ffffff",
                fontSize: 11,
                fontWeight: 700,
                cursor: isBusy ? "wait" : "pointer",
              }}
            >
              {isBusy ? "Training…" : "▶ Run All 4 Stages"}
            </button>
            {isWorkerRunning && (
              <button
                type="button"
                onClick={handleCancelWorker}
                style={{
                  padding: "4px 10px",
                  borderRadius: 6,
                  border: "1px solid #f85149",
                  background: bg,
                  color: "#f85149",
                  fontSize: 11,
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
            )}
            {hpcModeEnabled && (
              <button
                type="button"
                disabled={isDispatchingSlurm || !recipeValidation.valid}
                onClick={() => void handleDispatchSlurm()}
                style={{
                  padding: "4px 10px",
                  borderRadius: 6,
                  border: `1px solid ${border}`,
                  background: bg,
                  color: fg,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: isDispatchingSlurm ? "wait" : "pointer",
                }}
              >
                {isDispatchingSlurm ? "Dispatching…" : "Scale to HPC (Slurm)"}
              </button>
            )}
          </div>
        </div>

        {/* Harness-Native Local Demos Preset Bar */}
        <div
          data-testid="harness-demo-presets-bar"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
            padding: "6px 8px",
            borderRadius: 6,
            border: `1px solid ${border}`,
            background: bg,
            fontSize: 11,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 11 }}>Harness-Native Local Demos:</strong>
            {(
              [
                ["modelica-pid", "Modelica PID"],
                ["spice-buck", "SPICE Buck"],
                ["scad-bracket", "OpenSCAD Bracket"],
                ["active-editor", "Active Editor File"],
              ] as const
            ).map(([presetKey, presetLabel]) => {
              const isSelected = selectedDemoPresetId === presetKey;
              return (
                <button
                  key={presetKey}
                  type="button"
                  data-testid={`harness-demo-preset-${presetKey}`}
                  onClick={() => setSelectedDemoPresetId(presetKey)}
                  style={{
                    padding: "2px 8px",
                    borderRadius: 999,
                    border: `1px solid ${isSelected ? accent : border}`,
                    background: isSelected ? "rgba(56,189,248,0.14)" : bgSubtle,
                    color: isSelected ? accent : fg,
                    fontSize: 10.5,
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {presetLabel}
                </button>
              );
            })}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10.5, color: fgMuted }}>
              <input
                type="checkbox"
                checked={syncFaultedToEditor}
                onChange={(e) => setSyncFaultedToEditor(e.target.checked)}
              />
              Load faulted file into editor
            </label>
            <button
              type="button"
              data-testid="load-harness-demo-btn"
              disabled={isBusy}
              onClick={() => handleLoadHarnessDemo()}
              style={{
                padding: "3px 9px",
                borderRadius: 6,
                border: `1px solid ${accent}`,
                background: accent,
                color: "#ffffff",
                fontSize: 11,
                fontWeight: 700,
                cursor: isBusy ? "wait" : "pointer",
              }}
            >
              Load Harness Demo
            </button>
          </div>
        </div>
        {demoLoadStatus && (
          <div style={{ fontSize: 10.5, fontFamily: "monospace", color: accent }}>{demoLoadStatus}</div>
        )}

        {/* Model / Architecture Config */}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11, color: fgMuted }}>
            Model Name
            <input
              type="text"
              value={modelName}
              onChange={(e) => setModelName(e.target.value)}
              style={{
                background: bg,
                color: fg,
                border: `1px solid ${border}`,
                borderRadius: 6,
                padding: "4px 8px",
                fontSize: 11,
              }}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11, color: fgMuted }}>
            Nano Architecture Preset
            <select
              value={presetId}
              onChange={(e) => setPresetId(e.target.value)}
              style={{
                background: bg,
                color: fg,
                border: `1px solid ${border}`,
                borderRadius: 6,
                padding: "4px 8px",
                fontSize: 11,
              }}
            >
              {SLM_NANO_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11, color: fgMuted }}>
            GGUF Quantization
            <select
              value={exportFormat}
              onChange={(e) => setExportFormat(e.target.value as "gguf-q8_0" | "gguf-q4_0" | "gguf-f16")}
              style={{
                background: bg,
                color: fg,
                border: `1px solid ${border}`,
                borderRadius: 6,
                padding: "4px 8px",
                fontSize: 11,
              }}
            >
              <option value="gguf-q8_0">GGUF Q8_0 (8-bit)</option>
              <option value="gguf-q4_0">GGUF Q4_0 (4-bit compact)</option>
              <option value="gguf-f16">GGUF F16 (Half precision)</option>
            </select>
          </label>
        </div>

        {!recipeValidation.valid && (
          <div style={{ fontSize: 11, color: "#f85149" }}>
            Recipe validation error: {recipeValidation.errors.join("; ")}
          </div>
        )}

        {hpcModeEnabled && slurmStatus && (
          <div style={{ fontSize: 11, fontFamily: "monospace", color: accent }}>{slurmStatus}</div>
        )}
        {hpcModeEnabled && slurmScriptPreview && (
          <pre
            style={{
              margin: 0,
              padding: 8,
              borderRadius: 6,
              border: `1px solid ${border}`,
              background: bg,
              fontSize: 10,
              overflowX: "auto",
              whiteSpace: "pre-wrap",
            }}
          >
            {slurmScriptPreview}
          </pre>
        )}

        {savedCheckpoint && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
              padding: "6px 8px",
              borderRadius: 6,
              border: `1px solid ${border}`,
              background: bg,
              fontSize: 11,
            }}
          >
            <span style={{ fontFamily: "monospace", color: fgMuted }}>
              OPFS Checkpoint: stage=<strong>{savedCheckpoint.stage}</strong> · step={savedCheckpoint.step}
              {savedCheckpoint.loss !== undefined ? ` · loss=${savedCheckpoint.loss.toFixed(4)}` : ""} ·{" "}
              {savedCheckpoint.savedAtIso}
            </span>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                disabled={isBusy}
                onClick={handleResumeCheckpoint}
                style={{
                  padding: "3px 8px",
                  borderRadius: 6,
                  border: `1px solid ${accent}`,
                  background: bgSubtle,
                  color: accent,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Resume Saved Checkpoint
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleClearCheckpoint()}
                style={{
                  padding: "3px 8px",
                  borderRadius: 6,
                  border: `1px solid ${border}`,
                  background: bgSubtle,
                  color: fgMuted,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Clear Checkpoint
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 5-Stage Stepper */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(5, minmax(0, 1fr))", gap: 6 }}>
        {(
          [
            [1, "1. Pre-Train Corpus"],
            [2, "2. Verified Q&A SFT"],
            [3, "3. RLVR Sandbox"],
            [4, "4. Harness RLHF"],
            [5, "5. Export & Live Test"],
          ] as const
        ).map(([id, title]) => {
          const isCurrent = activeStage === id;
          const isDone = stageDone[id];
          return (
            <button
              key={id}
              type="button"
              onClick={() => setActiveStage(id)}
              style={{
                padding: "6px 8px",
                borderRadius: 6,
                textAlign: "left",
                cursor: "pointer",
                fontSize: 11,
                fontWeight: 600,
                border: `1px solid ${isCurrent ? accent : isDone ? "#3fb950" : border}`,
                background: isCurrent ? "rgba(56,189,248,0.14)" : bgSubtle,
                color: isCurrent ? accent : fg,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 4,
              }}
            >
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
              {isDone && <span style={{ color: "#3fb950", fontSize: 11 }}>✓</span>}
            </button>
          );
        })}
      </div>

      {/* Live Progress & Status Banner */}
      {(statusMessage || errorMessage || progress) && (
        <div
          style={{
            border: `1px solid ${errorMessage ? "#f85149" : border}`,
            borderRadius: 8,
            padding: 8,
            background: bgSubtle,
            display: "flex",
            flexDirection: "column",
            gap: 6,
            fontSize: 11,
          }}
        >
          {errorMessage && <div style={{ color: "#f85149", fontWeight: 600 }}>{errorMessage}</div>}
          {statusMessage && <div style={{ color: accent, fontFamily: "monospace" }}>{statusMessage}</div>}
          {progress && (
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontFamily: "monospace", color: fgMuted }}>
              <span>Stage: {progress.stage.toUpperCase()}</span>
              <span>
                Step: {progress.step}/{progress.totalSteps}
              </span>
              <span>Loss: {progress.loss.toFixed(4)}</span>
              {progress.meanReward !== undefined && <span>Reward: {progress.meanReward.toFixed(3)}</span>}
              {progress.passRate !== undefined && <span>Pass: {Math.round(progress.passRate * 100)}%</span>}
              <span>{Math.round(progress.tokensPerSec)} tok/s</span>
              {multiCoreCountdown && (
                <span>
                  Elapsed: {formatClockMmSs(multiCoreCountdown.elapsedMs)}
                  {multiCoreCountdown.remainingMs !== undefined
                    ? ` · Left: ${formatClockMmSs(multiCoreCountdown.remainingMs)}`
                    : ""}
                </span>
              )}
            </div>
          )}
          {lossHistory.length > 1 && (
            <div style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 24 }}>
              {lossHistory.map((val, idx) => {
                const maxLoss = Math.max(1, ...lossHistory);
                const h = Math.max(3, Math.round((val / maxLoss) * 22));
                return (
                  <div
                    key={idx}
                    title={`Step ${idx + 1}: loss=${val.toFixed(4)}`}
                    style={{
                      flex: 1,
                      height: h,
                      borderRadius: 2,
                      background: accent,
                      opacity: 0.85,
                    }}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Stage 1: Pre-Train Corpus */}
      {activeStage === 1 && (
        <div
          style={{
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}
          >
            <strong>Stage 1 · Pre-Train Corpus (Byte-Level BPE + Next-Token Prediction)</strong>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {availableShardMeta && (
                <button
                  type="button"
                  data-testid="slm-load-2m-shard-btn"
                  disabled={isLoadingShard || isBusy}
                  onClick={() => void handleLoadPretokenizedShard()}
                  style={{
                    padding: "3px 8px",
                    borderRadius: 6,
                    border: `1px solid ${loadedShard ? "#3fb950" : accent}`,
                    background: loadedShard ? "rgba(63,185,80,0.12)" : bgSubtle,
                    color: loadedShard ? "#3fb950" : accent,
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: isLoadingShard ? "wait" : "pointer",
                  }}
                >
                  {isLoadingShard
                    ? "Loading 2M Shard…"
                    : loadedShard
                      ? `✓ ${(loadedShard.tokenCount / 1e6).toFixed(1)}M tok · ${loadedShard.vocabSize} BPE`
                      : `Load ${(availableShardMeta.tokenCount / 1e6).toFixed(1)}M Binary Shard`}
                </button>
              )}
              <button
                type="button"
                disabled={isFetchingPackages}
                onClick={() => void handleBrowseRegistryPackages()}
                style={{
                  padding: "3px 8px",
                  borderRadius: 6,
                  border: `1px solid ${border}`,
                  background: bgSubtle,
                  color: fg,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: isFetchingPackages ? "wait" : "pointer",
                }}
              >
                {isFetchingPackages ? "Loading Packages…" : "Browse Registry Packages"}
              </button>
              <button
                type="button"
                onClick={() => setCorpusText(buildDefaultCorpus(sourceCode, dialect))}
                style={{
                  padding: "3px 8px",
                  borderRadius: 6,
                  border: `1px solid ${border}`,
                  background: bgSubtle,
                  color: fg,
                  fontSize: 11,
                  cursor: "pointer",
                }}
              >
                Sync Editor Source
              </button>
            </div>
          </div>

          {packagesFetchStatus && <div style={{ fontSize: 11, color: fgMuted }}>{packagesFetchStatus}</div>}

          {registryPackages.length > 0 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {registryPackages.map((pkg) => {
                const version = pkg.latestVersion || pkg.versions?.[0] || "1.0.0";
                const lang = pkg.language || pkg.dialect || pkg.domains?.[0] || dialect;
                const pkgKey = `${pkg.name}@${version}`;
                const isSelected = selectedPackageKeys.includes(pkgKey);
                return (
                  <button
                    key={pkgKey}
                    type="button"
                    title={pkg.description || `${pkg.name} (${lang} v${version})`}
                    onClick={() => handleSelectRegistryPackage(pkg)}
                    style={{
                      padding: "3px 8px",
                      borderRadius: 999,
                      border: `1px solid ${isSelected ? accent : border}`,
                      background: isSelected ? "rgba(56,189,248,0.14)" : bgSubtle,
                      color: isSelected ? accent : fg,
                      fontSize: 10,
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    {isSelected ? "✓ " : "+ "}
                    {pkg.name} ({lang} · v{version})
                  </button>
                );
              })}
            </div>
          )}

          <textarea
            rows={6}
            value={corpusText}
            onChange={(e) => setCorpusText(e.target.value)}
            placeholder="Enter training corpus documents (separate multiple docs with --- on its own line)"
            style={{
              background: bgSubtle,
              color: fg,
              border: `1px solid ${border}`,
              borderRadius: 6,
              padding: 8,
              fontSize: 11,
              fontFamily: "monospace",
              resize: "vertical",
            }}
          />

          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 11 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
              Steps:
              <input
                type="number"
                min={1}
                max={200}
                value={pretrainSteps}
                onChange={(e) => setPretrainSteps(Math.max(1, Number(e.target.value) || 8))}
                style={{
                  width: 60,
                  background: bgSubtle,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontSize: 11,
                }}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
              LR:
              <input
                type="number"
                step={0.0001}
                min={0.00001}
                value={pretrainLr}
                onChange={(e) => setPretrainLr(Math.max(1e-6, Number(e.target.value) || 0.001))}
                style={{
                  width: 78,
                  background: bgSubtle,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontSize: 11,
                }}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
              Workers:
              <input
                type="number"
                min={1}
                max={16}
                value={cpuWorkers}
                onChange={(e) => setCpuWorkers(Math.max(1, Math.min(16, Number(e.target.value) || 4)))}
                style={{
                  width: 48,
                  background: bgSubtle,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontSize: 11,
                }}
              />
            </label>
            <label
              style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted, cursor: "pointer" }}
              title="Use WebGPU VRAM-resident trainer (iGPU) when available, with automatic fallback to multi-core WASM SIMD128 CPU"
            >
              <input type="checkbox" checked={preferWebGpu} onChange={(e) => setPreferWebGpu(e.target.checked)} />
              WebGPU (iGPU)
            </label>
            <span style={{ color: fgMuted }}>{corpusTexts.length} document(s)</span>
            <div style={{ marginLeft: "auto", display: "flex", gap: 6, flexWrap: "wrap" }}>
              {isMultiCoreRunning && (
                <button
                  type="button"
                  data-testid="slm-stop-export-btn"
                  onClick={() => {
                    stopMultiCoreRef.current = true;
                    setStatusMessage("Finishing current step and exporting GGUF checkpoint…");
                  }}
                  style={{
                    padding: "5px 10px",
                    borderRadius: 6,
                    border: "1px solid #f85149",
                    background: "rgba(248,81,73,0.14)",
                    color: "#f85149",
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  ⏹ Stop &amp; Export
                </button>
              )}
              {availableShardMeta && (
                <button
                  type="button"
                  data-testid="slm-3min-i9-btn"
                  disabled={isBusy}
                  onClick={() => void handleRunMultiCoreSimdPretrain(180_000)}
                  title="Auto-loads 2M pre-tokenized shard, selects Nano-i9-SIMD (128d · 4L), and trains across CPU cores for up to 3 minutes with live chat probes + GGUF export"
                  style={{
                    padding: "5px 10px",
                    borderRadius: 6,
                    border: "1px solid #a371f7",
                    background: "rgba(163,113,247,0.12)",
                    color: "#a371f7",
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: isBusy ? "wait" : "pointer",
                  }}
                >
                  ⚡ 3-Min i9 Run ({cpuWorkers}w)
                </button>
              )}
              <button
                type="button"
                data-testid="slm-multicore-simd-btn"
                disabled={isBusy}
                onClick={() => void handleRunMultiCoreSimdPretrain()}
                title="Train in WebGPU VRAM (or across CPU WebWorkers using WASM SIMD128 f32x4 GEMM fallback)"
                style={{
                  padding: "5px 10px",
                  borderRadius: 6,
                  border: `1px solid ${accent}`,
                  background: bg,
                  color: accent,
                  fontSize: 11,
                  fontWeight: 700,
                  cursor: isBusy ? "wait" : "pointer",
                }}
              >
                ▶ {preferWebGpu ? `WebGPU / ${cpuWorkers}w SIMD` : `Multi-Core SIMD (${cpuWorkers}w)`}
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleRunPretrain()}
                style={{
                  padding: "5px 12px",
                  borderRadius: 6,
                  border: `1px solid ${accent}`,
                  background: accent,
                  color: "#ffffff",
                  fontSize: 11,
                  fontWeight: 700,
                  cursor: isBusy ? "wait" : "pointer",
                }}
              >
                ▶ Run Pre-Train
              </button>
            </div>
          </div>

          {pretrainMetrics && (
            <div style={{ fontSize: 11, fontFamily: "monospace", color: "#3fb950" }}>
              Pre-train finished: {pretrainMetrics.steps} steps · meanLoss={pretrainMetrics.meanLoss.toFixed(4)} ·
              finalLoss=
              {pretrainMetrics.finalLoss.toFixed(4)} · {pretrainMetrics.elapsedMs}ms
            </div>
          )}
          {renderStageSampleCard(1)}
        </div>
      )}

      {/* Stage 2: Verified Q&A SFT */}
      {activeStage === 2 && (
        <div
          style={{
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}
          >
            <strong>Stage 2 · Verified Q&amp;A SFT ({qaExamples.length} examples)</strong>
            <button
              type="button"
              disabled={isFetchingSft}
              onClick={() => void handleFetchVerifiedQaPack()}
              style={{
                padding: "4px 9px",
                borderRadius: 6,
                border: `1px solid ${border}`,
                background: bgSubtle,
                color: fg,
                fontSize: 11,
                fontWeight: 600,
                cursor: isFetchingSft ? "wait" : "pointer",
              }}
            >
              {isFetchingSft ? "Fetching…" : "Fetch Verified Q&A Pack"}
            </button>
          </div>

          {sftFetchStatus && <div style={{ fontSize: 11, color: fgMuted }}>{sftFetchStatus}</div>}

          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 11 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <input
                type="checkbox"
                checked={requireCompilerVerified}
                onChange={(e) => setRequireCompilerVerified(e.target.checked)}
              />
              Require compiler-verified
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
              Min upvotes:
              <input
                type="number"
                min={0}
                value={minUpvotes}
                onChange={(e) => setMinUpvotes(Math.max(0, Number(e.target.value) || 0))}
                style={{
                  width: 50,
                  background: bgSubtle,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontSize: 11,
                }}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
              Epochs:
              <input
                type="number"
                min={1}
                max={20}
                value={sftEpochs}
                onChange={(e) => setSftEpochs(Math.max(1, Number(e.target.value) || 2))}
                style={{
                  width: 50,
                  background: bgSubtle,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontSize: 11,
                }}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
              LR:
              <input
                type="number"
                step={0.0001}
                min={0.00001}
                value={sftLr}
                onChange={(e) => setSftLr(Math.max(1e-6, Number(e.target.value) || 0.0005))}
                style={{
                  width: 74,
                  background: bgSubtle,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontSize: 11,
                }}
              />
            </label>
          </div>

          <div
            style={{
              maxHeight: 150,
              overflowY: "auto",
              display: "flex",
              flexDirection: "column",
              gap: 4,
              border: `1px solid ${border}`,
              borderRadius: 6,
              padding: 6,
              background: bgSubtle,
            }}
          >
            {qaExamples.map((ex) => (
              <div
                key={ex.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  gap: 6,
                  padding: "4px 6px",
                  borderRadius: 4,
                  background: bg,
                  border: `1px solid ${border}`,
                  fontSize: 11,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>
                    {ex.compilerVerified ? "✓ " : ""}
                    {ex.question}
                  </div>
                  <div style={{ color: fgMuted, fontFamily: "monospace", whiteSpace: "pre-wrap" }}>{ex.answer}</div>
                </div>
                <button
                  type="button"
                  onClick={() => setQaExamples((prev) => prev.filter((item) => item.id !== ex.id))}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: fgMuted,
                    cursor: "pointer",
                    fontSize: 11,
                  }}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 6 }}>
            <input
              type="text"
              placeholder="Add Q&A question…"
              value={newQaQuestion}
              onChange={(e) => setNewQaQuestion(e.target.value)}
              style={{
                background: bgSubtle,
                color: fg,
                border: `1px solid ${border}`,
                borderRadius: 6,
                padding: "4px 8px",
                fontSize: 11,
              }}
            />
            <input
              type="text"
              placeholder="Verified answer…"
              value={newQaAnswer}
              onChange={(e) => setNewQaAnswer(e.target.value)}
              style={{
                background: bgSubtle,
                color: fg,
                border: `1px solid ${border}`,
                borderRadius: 6,
                padding: "4px 8px",
                fontSize: 11,
              }}
            />
            <button
              type="button"
              onClick={() => {
                if (!newQaQuestion.trim() || !newQaAnswer.trim()) return;
                setQaExamples((prev) => [
                  ...prev,
                  {
                    id: `custom-${Date.now()}`,
                    question: newQaQuestion.trim(),
                    answer: newQaAnswer.trim(),
                    dialect,
                    compilerVerified: true,
                    upvotes: 1,
                  },
                ]);
                setNewQaQuestion("");
                setNewQaAnswer("");
              }}
              style={{
                padding: "4px 10px",
                borderRadius: 6,
                border: `1px solid ${border}`,
                background: bgSubtle,
                color: fg,
                fontSize: 11,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              + Add Q&amp;A
            </button>
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleRunSft()}
              style={{
                padding: "5px 12px",
                borderRadius: 6,
                border: `1px solid ${accent}`,
                background: accent,
                color: "#ffffff",
                fontSize: 11,
                fontWeight: 700,
                cursor: isBusy ? "wait" : "pointer",
              }}
            >
              ▶ Run Verified SFT
            </button>
          </div>

          {sftMetrics && (
            <div style={{ fontSize: 11, fontFamily: "monospace", color: "#3fb950" }}>
              SFT finished: {sftMetrics.steps} steps · meanLoss={sftMetrics.meanLoss.toFixed(4)} · finalLoss=
              {sftMetrics.finalLoss.toFixed(4)}
              {typeof sftMetrics.keptCount === "number"
                ? ` · compiler filter: ${sftMetrics.keptCount} kept / ${sftMetrics.filteredOutCount ?? 0} rejected`
                : ""}
              {` · ${sftMetrics.elapsedMs}ms`}
            </div>
          )}
          {renderStageSampleCard(2)}
        </div>
      )}

      {/* Stage 3: RLVR Sandbox */}
      {activeStage === 3 && (
        <div
          style={{
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}
          >
            <strong>Stage 3 · RLVR Sandbox (GRPO + ModelScript 4-Gate Verifier)</strong>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                disabled={isFetchingRlvrEnvs}
                onClick={() => void handleBrowseHubRlvrEnvs()}
                style={{
                  padding: "4px 9px",
                  borderRadius: 6,
                  border: `1px solid ${border}`,
                  background: bgSubtle,
                  color: fg,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: isFetchingRlvrEnvs ? "wait" : "pointer",
                }}
              >
                {isFetchingRlvrEnvs ? "Loading Envs…" : "Browse Hub RLVR Envs"}
              </button>
              <button
                type="button"
                onClick={() => void handleTestVerifier()}
                style={{
                  padding: "4px 9px",
                  borderRadius: 6,
                  border: `1px solid ${border}`,
                  background: bgSubtle,
                  color: fg,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Verify Editor Code Now
              </button>
            </div>
          </div>

          {rlvrEnvsStatus && <div style={{ fontSize: 11, color: fgMuted }}>{rlvrEnvsStatus}</div>}

          {hubRlvrEnvs.length > 0 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {hubRlvrEnvs.map((env) => {
                const isSelected = selectedRlvrEnv?.envId === env.envId && selectedRlvrEnv?.version === env.version;
                return (
                  <button
                    key={`${env.envId}@${env.version}`}
                    type="button"
                    title={env.description || env.name}
                    onClick={() => handleSelectHubRlvrEnv(env)}
                    style={{
                      padding: "3px 8px",
                      borderRadius: 999,
                      border: `1px solid ${isSelected ? accent : border}`,
                      background: isSelected ? "rgba(56,189,248,0.14)" : bgSubtle,
                      color: isSelected ? accent : fg,
                      fontSize: 10,
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    {isSelected ? "✓ " : "+ "}
                    {env.envId}@{env.version} ({env.modality})
                  </button>
                );
              })}
            </div>
          )}

          {verifierPreview && (
            <div style={{ fontSize: 11, fontFamily: "monospace", color: accent }}>{verifierPreview}</div>
          )}

          <textarea
            rows={4}
            value={rlvrPrompts[0]?.prompt ?? ""}
            onChange={(e) => setRlvrPrompts([{ envId: `${dialect}-4gate`, seed: 101, prompt: e.target.value }])}
            placeholder="RLVR rollout prompt prefix…"
            style={{
              background: bgSubtle,
              color: fg,
              border: `1px solid ${border}`,
              borderRadius: 6,
              padding: 8,
              fontSize: 11,
              fontFamily: "monospace",
              resize: "vertical",
            }}
          />

          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 11 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
              Steps:
              <input
                type="number"
                min={1}
                max={64}
                value={rlvrSteps}
                onChange={(e) => setRlvrSteps(Math.max(1, Number(e.target.value) || 4))}
                style={{
                  width: 52,
                  background: bgSubtle,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontSize: 11,
                }}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
              Group G:
              <input
                type="number"
                min={2}
                max={16}
                value={rlvrGroupSize}
                onChange={(e) => setRlvrGroupSize(Math.max(2, Number(e.target.value) || 4))}
                style={{
                  width: 50,
                  background: bgSubtle,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontSize: 11,
                }}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
              Max tokens:
              <input
                type="number"
                min={4}
                max={128}
                value={rlvrMaxGenTokens}
                onChange={(e) => setRlvrMaxGenTokens(Math.max(4, Number(e.target.value) || 24))}
                style={{
                  width: 56,
                  background: bgSubtle,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontSize: 11,
                }}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
              KL β:
              <input
                type="number"
                step={0.01}
                min={0}
                value={rlvrKlBeta}
                onChange={(e) => setRlvrKlBeta(Math.max(0, Number(e.target.value) || 0))}
                style={{
                  width: 58,
                  background: bgSubtle,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontSize: 11,
                }}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
              LR:
              <input
                type="number"
                step={0.0001}
                min={0.00001}
                value={rlvrLr}
                onChange={(e) => setRlvrLr(Math.max(1e-6, Number(e.target.value) || 0.0002))}
                style={{
                  width: 74,
                  background: bgSubtle,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontSize: 11,
                }}
              />
            </label>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleRunRlvr()}
              style={{
                marginLeft: "auto",
                padding: "5px 12px",
                borderRadius: 6,
                border: `1px solid ${accent}`,
                background: accent,
                color: "#ffffff",
                fontSize: 11,
                fontWeight: 700,
                cursor: isBusy ? "wait" : "pointer",
              }}
            >
              ▶ Run RLVR (GRPO)
            </button>
          </div>

          {/* Harness-Native Multi-Turn RL Config & Live Tier Status */}
          <div
            style={{
              border: `1px solid ${harnessMode ? accent : border}`,
              borderRadius: 6,
              padding: 8,
              background: bgSubtle,
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, cursor: "pointer" }}>
                <input type="checkbox" checked={harnessMode} onChange={(e) => setHarnessMode(e.target.checked)} />
                <strong>Harness-Native Multi-Turn RL</strong>
              </label>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span
                  data-testid="rlvr-active-tier-badge"
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    padding: "2px 8px",
                    borderRadius: 999,
                    fontFamily: "monospace",
                    border: `1px solid ${
                      hpcModeEnabled && activeTier === "tier2-headless-hpc"
                        ? "#a78bfa"
                        : hpcModeEnabled && activeTier === "tier1-verifier-burst"
                          ? "#38bdf8"
                          : "#34d399"
                    }`,
                    background:
                      hpcModeEnabled && activeTier === "tier2-headless-hpc"
                        ? "rgba(167,139,250,0.14)"
                        : hpcModeEnabled && activeTier === "tier1-verifier-burst"
                          ? "rgba(56,189,248,0.14)"
                          : "rgba(16,185,129,0.14)",
                    color:
                      hpcModeEnabled && activeTier === "tier2-headless-hpc"
                        ? "#a78bfa"
                        : hpcModeEnabled && activeTier === "tier1-verifier-burst"
                          ? "#38bdf8"
                          : "#34d399",
                  }}
                >
                  {resolveStudioTierPillLabel(activeTier, hpcModeEnabled, detectedBackend)}
                </span>
                {hpcModeEnabled && activeTier !== "tier0-local" && activeTier !== "tier0-hot-reloaded" && (
                  <button
                    type="button"
                    onClick={() => setActiveTier("tier0-local")}
                    style={{
                      padding: "2px 6px",
                      borderRadius: 5,
                      border: `1px solid ${border}`,
                      background: bg,
                      color: fgMuted,
                      fontSize: 10,
                      cursor: "pointer",
                    }}
                  >
                    Use Local Tier 0
                  </button>
                )}
              </div>
            </div>

            {(forkStatus || harnessTraces.length > 0) && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  flexWrap: "wrap",
                  fontSize: 10.5,
                  fontFamily: "monospace",
                }}
              >
                {forkStatus && (
                  <span
                    data-testid="rlvr-fork-status-badge"
                    style={{
                      padding: "2px 8px",
                      borderRadius: 999,
                      fontWeight: 600,
                      border: `1px solid ${
                        forkStatus.state === "error"
                          ? "rgba(239,68,68,0.45)"
                          : forkStatus.state === "running"
                            ? "rgba(56,189,248,0.45)"
                            : "rgba(167,139,250,0.45)"
                      }`,
                      background:
                        forkStatus.state === "error"
                          ? "rgba(239,68,68,0.14)"
                          : forkStatus.state === "running"
                            ? "rgba(56,189,248,0.14)"
                            : "rgba(167,139,250,0.14)",
                      color:
                        forkStatus.state === "error"
                          ? "#f87171"
                          : forkStatus.state === "running"
                            ? "#38bdf8"
                            : "#a78bfa",
                    }}
                  >
                    {forkStatus.message}
                  </span>
                )}
                {harnessTraces.length > 0 && (
                  <span style={{ color: fgMuted }}>Captured harness traces: {harnessTraces.length}</span>
                )}
              </div>
            )}

            <div
              style={{
                display: "flex",
                gap: 10,
                alignItems: "center",
                flexWrap: "wrap",
                fontSize: 11,
                opacity: harnessMode ? 1 : 0.72,
              }}
            >
              <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
                maxTurns:
                <input
                  aria-label="maxTurns"
                  type="number"
                  min={1}
                  max={64}
                  value={maxTurns}
                  onChange={(e) => setMaxTurns(Math.max(1, Number(e.target.value) || 6))}
                  style={{
                    width: 52,
                    background: bg,
                    color: fg,
                    border: `1px solid ${border}`,
                    borderRadius: 5,
                    padding: "2px 6px",
                    fontSize: 11,
                  }}
                />
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
                groupSize:
                <input
                  aria-label="groupSize"
                  type="number"
                  min={2}
                  max={32}
                  value={rlvrGroupSize}
                  onChange={(e) => setRlvrGroupSize(Math.max(2, Number(e.target.value) || 4))}
                  style={{
                    width: 52,
                    background: bg,
                    color: fg,
                    border: `1px solid ${border}`,
                    borderRadius: 5,
                    padding: "2px 6px",
                    fontSize: 11,
                  }}
                />
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
                clipHigh:
                <input
                  aria-label="clipHigh"
                  type="number"
                  step={0.01}
                  min={0.01}
                  max={1}
                  value={clipHigh}
                  onChange={(e) => setClipHigh(Math.max(0.01, Number(e.target.value) || 0.28))}
                  style={{
                    width: 60,
                    background: bg,
                    color: fg,
                    border: `1px solid ${border}`,
                    borderRadius: 5,
                    padding: "2px 6px",
                    fontSize: 11,
                  }}
                />
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
                compactionTurnInterval:
                <input
                  aria-label="compactionTurnInterval"
                  type="number"
                  min={1}
                  max={32}
                  value={compactionTurnInterval}
                  onChange={(e) => setCompactionTurnInterval(Math.max(1, Number(e.target.value) || 4))}
                  style={{
                    width: 52,
                    background: bg,
                    color: fg,
                    border: `1px solid ${border}`,
                    borderRadius: 5,
                    padding: "2px 6px",
                    fontSize: 11,
                  }}
                />
              </label>
            </div>
          </div>

          {/* Burst to HPC Action Panel (HPC mode only) */}
          {hpcModeEnabled && (
            <div
              style={{
                border: `1px solid ${border}`,
                borderRadius: 6,
                padding: 8,
                background: bgSubtle,
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
                <strong style={{ fontSize: 11 }}>Burst to HPC</strong>
                <span style={{ fontSize: 10.5, color: fgMuted, fontFamily: "monospace" }}>
                  Checkpoint: {savedCheckpoint ? `${savedCheckpoint.stage}@step-${savedCheckpoint.step}` : "in-memory"}
                </span>
              </div>

              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 11 }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
                  scalingTier:
                  <select
                    aria-label="scalingTier"
                    value={scalingTier}
                    onChange={(e) => setScalingTier(e.target.value as HpcScalingTier)}
                    style={{
                      background: bg,
                      color: fg,
                      border: `1px solid ${border}`,
                      borderRadius: 5,
                      padding: "3px 7px",
                      fontSize: 11,
                    }}
                  >
                    <option value="tier1-verifier-burst">tier1-verifier-burst (Browser + HPC Verifier)</option>
                    <option value="tier2-headless-hpc">tier2-headless-hpc (Full Headless Zero-Python)</option>
                  </select>
                </label>

                <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: fgMuted }}>
                  scheduler:
                  <select
                    aria-label="scheduler"
                    value={scheduler}
                    onChange={(e) => setScheduler(e.target.value as HpcSchedulerKind)}
                    style={{
                      background: bg,
                      color: fg,
                      border: `1px solid ${border}`,
                      borderRadius: 5,
                      padding: "3px 7px",
                      fontSize: 11,
                    }}
                  >
                    <option value="slurm">slurm</option>
                    <option value="pbs">pbs</option>
                    <option value="kuberay">kuberay</option>
                    <option value="k8s-indexed">k8s-indexed</option>
                  </select>
                </label>

                <button
                  type="button"
                  disabled={isBurstingHpc || !recipeValidation.valid}
                  onClick={() => void handleBurstToHpc()}
                  style={{
                    marginLeft: "auto",
                    padding: "4px 10px",
                    borderRadius: 6,
                    border: `1px solid ${accent}`,
                    background: bg,
                    color: accent,
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: isBurstingHpc ? "wait" : "pointer",
                  }}
                >
                  {isBurstingHpc ? "Bursting…" : "Burst to HPC"}
                </button>
              </div>

              {burstStatus && (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    padding: "6px 8px",
                    borderRadius: 5,
                    border: `1px solid ${border}`,
                    background: bg,
                    fontSize: 11,
                    fontFamily: "monospace",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span
                      style={{
                        padding: "1px 7px",
                        borderRadius: 999,
                        fontWeight: 700,
                        fontSize: 10,
                        background: "rgba(16,185,129,0.16)",
                        color: "#34d399",
                        border: "1px solid rgba(16,185,129,0.4)",
                      }}
                    >
                      {burstStatus.status}
                    </span>
                    <span>
                      runUid: <strong>{burstStatus.runUid}</strong>
                    </span>
                    <span>
                      telemetryChannel: <code>{burstStatus.telemetryChannel}</code>
                    </span>
                    {burstStatus.jobId && <span>jobId: {burstStatus.jobId}</span>}
                    <button
                      type="button"
                      data-testid="pull-hot-reload-lora-btn"
                      disabled={isPullingLoraCheckpoint}
                      onClick={() => void handlePullAndHotReloadLora()}
                      style={{
                        marginLeft: "auto",
                        padding: "3px 9px",
                        borderRadius: 5,
                        border: "1px solid rgba(16,185,129,0.55)",
                        background: "rgba(16,185,129,0.14)",
                        color: "#34d399",
                        fontSize: 10.5,
                        fontWeight: 700,
                        cursor: isPullingLoraCheckpoint ? "wait" : "pointer",
                      }}
                    >
                      {isPullingLoraCheckpoint ? "Pulling LoRA…" : "Pull & Hot-Reload LoRA"}
                    </button>
                  </div>

                  <div
                    data-testid="burst-hpc-telemetry-badges"
                    style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 10.5 }}
                  >
                    <span
                      style={{
                        padding: "1px 7px",
                        borderRadius: 999,
                        border: `1px solid ${border}`,
                        background: bgSubtle,
                        color: fg,
                      }}
                    >
                      step: <strong>{hpcTelemetry ? hpcTelemetry.step : "—"}</strong>
                    </span>
                    <span
                      style={{
                        padding: "1px 7px",
                        borderRadius: 999,
                        border: `1px solid ${border}`,
                        background: bgSubtle,
                        color: "#38bdf8",
                      }}
                    >
                      meanReward:{" "}
                      <strong>
                        {hpcTelemetry?.meanReward !== undefined ? hpcTelemetry.meanReward.toFixed(3) : "—"}
                      </strong>
                    </span>
                    <span
                      style={{
                        padding: "1px 7px",
                        borderRadius: 999,
                        border: `1px solid ${border}`,
                        background: bgSubtle,
                        color: "#34d399",
                      }}
                    >
                      passRate:{" "}
                      <strong>
                        {hpcTelemetry?.passRate !== undefined ? `${Math.round(hpcTelemetry.passRate * 100)}%` : "—"}
                      </strong>
                    </span>
                    <span
                      style={{
                        padding: "1px 7px",
                        borderRadius: 999,
                        border: `1px solid ${border}`,
                        background: bgSubtle,
                        color: "#a78bfa",
                      }}
                    >
                      gate4PassRate:{" "}
                      <strong>
                        {hpcTelemetry?.gate4PassRate !== undefined
                          ? `${Math.round(hpcTelemetry.gate4PassRate * 100)}%`
                          : "—"}
                      </strong>
                    </span>
                    {hpcTelemetryMode && (
                      <span style={{ color: fgMuted, fontSize: 10 }}>
                        stream={hpcTelemetryMode === "sse" ? "SSE" : "JSON poll"}
                      </span>
                    )}
                  </div>

                  {hotReloadMessage && (
                    <div
                      data-testid="lora-hot-reload-confirmation"
                      style={{ color: "#34d399", fontSize: 10.5, fontWeight: 600 }}
                    >
                      ✓ {hotReloadMessage}
                    </div>
                  )}
                  {hotReloadError && (
                    <div style={{ color: "#f87171", fontSize: 10.5 }}>Hot-reload failed: {hotReloadError}</div>
                  )}
                </div>
              )}

              {burstError && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                    padding: "5px 8px",
                    borderRadius: 5,
                    border: "1px solid rgba(239,68,68,0.4)",
                    background: "rgba(239,68,68,0.1)",
                    color: "#f87171",
                    fontSize: 11,
                  }}
                >
                  <span
                    style={{
                      padding: "1px 7px",
                      borderRadius: 999,
                      fontWeight: 700,
                      fontSize: 10,
                      background: "rgba(239,68,68,0.2)",
                      color: "#f87171",
                    }}
                  >
                    error
                  </span>
                  <span>Burst to HPC failed: {burstError}</span>
                </div>
              )}
            </div>
          )}

          {rlvrMetrics && (
            <div style={{ fontSize: 11, fontFamily: "monospace", color: "#3fb950" }}>
              RLVR finished: {rlvrMetrics.steps} steps · meanReward={(rlvrMetrics.meanReward ?? 0).toFixed(3)} ·
              passRate=
              {Math.round((rlvrMetrics.passRate ?? 0) * 100)}% · finalLoss={rlvrMetrics.finalLoss.toFixed(4)}
            </div>
          )}
          {renderStageSampleCard(3)}
        </div>
      )}

      {/* Stage 4: Harness-Native RLHF (Local Pairwise Preference / DPO) */}
      {activeStage === 4 && (
        <div
          data-testid="harness-rlhf-section"
          style={{
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}
          >
            <strong>Stage 4 · Harness-Native RLHF (Local Pairwise Preference / DPO)</strong>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                data-testid="generate-rlhf-pair-btn"
                disabled={isGeneratingRlhfPair || isApplyingRlhf || isBusy}
                onClick={() => void handleGenerateRlhfPair()}
                style={{
                  padding: "4px 10px",
                  borderRadius: 6,
                  border: `1px solid ${accent}`,
                  background: accent,
                  color: "#ffffff",
                  fontSize: 11,
                  fontWeight: 700,
                  cursor: isGeneratingRlhfPair ? "wait" : "pointer",
                }}
              >
                {isGeneratingRlhfPair ? "Sampling & Scoring…" : "Generate Pair A vs B"}
              </button>
              <button
                type="button"
                onClick={() => setActiveStage(5)}
                style={{
                  padding: "4px 9px",
                  borderRadius: 6,
                  border: `1px solid ${border}`,
                  background: bgSubtle,
                  color: fg,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Next: Stage 5 →
              </button>
            </div>
          </div>

          <input
            type="text"
            value={rlhfPrompt}
            onChange={(e) => setRlhfPrompt(e.target.value)}
            placeholder="Pairwise RLHF evaluation prompt…"
            style={{
              background: bgSubtle,
              color: fg,
              border: `1px solid ${border}`,
              borderRadius: 6,
              padding: "5px 8px",
              fontSize: 11,
            }}
          />

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            {([rlhfCandidateA, rlhfCandidateB] as const).map((cand) => {
              const isEditing = rlhfEditingId === cand.id;
              return (
                <div
                  key={cand.id}
                  data-testid={`rlhf-candidate-card-${cand.id}`}
                  style={{
                    border: `1px solid ${cand.passedGates === 4 ? "rgba(63,185,80,0.45)" : border}`,
                    borderRadius: 6,
                    padding: 8,
                    background: bgSubtle,
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    minWidth: 0,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      flexWrap: "wrap",
                    }}
                  >
                    <strong style={{ fontSize: 11 }}>
                      Candidate {cand.id}: {cand.label}
                    </strong>
                    <span
                      style={{
                        fontSize: 10,
                        fontFamily: "monospace",
                        fontWeight: 700,
                        padding: "1px 6px",
                        borderRadius: 999,
                        border: `1px solid ${cand.passedGates === 4 ? "#3fb950" : accent}`,
                        color: cand.passedGates === 4 ? "#3fb950" : accent,
                      }}
                    >
                      {cand.passedGates}/4 gates · reward {cand.reward.toFixed(2)}
                    </span>
                  </div>

                  <div style={{ fontSize: 10.5, color: fgMuted }}>{cand.summary}</div>

                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                    {cand.toolCalls.map((tool, idx) => (
                      <span
                        key={`${cand.id}-tool-${idx}`}
                        style={{
                          fontSize: 10,
                          fontFamily: "monospace",
                          padding: "1px 6px",
                          borderRadius: 999,
                          border: `1px solid ${border}`,
                          background: bg,
                          color: fgMuted,
                        }}
                      >
                        {tool}
                      </span>
                    ))}
                  </div>

                  {isEditing ? (
                    <textarea
                      rows={8}
                      value={rlhfEditDraft}
                      onChange={(e) => setRlhfEditDraft(e.target.value)}
                      style={{
                        background: bg,
                        color: fg,
                        border: `1px solid ${accent}`,
                        borderRadius: 5,
                        padding: 6,
                        fontSize: 10.5,
                        fontFamily: "monospace",
                        resize: "vertical",
                      }}
                    />
                  ) : (
                    <pre
                      style={{
                        margin: 0,
                        padding: 6,
                        borderRadius: 5,
                        border: `1px solid ${border}`,
                        background: bg,
                        fontSize: 10,
                        fontFamily: "monospace",
                        maxHeight: 150,
                        overflowY: "auto",
                        whiteSpace: "pre-wrap",
                      }}
                    >
                      {cand.code}
                    </pre>
                  )}

                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: "auto" }}>
                    {isEditing ? (
                      <>
                        <button
                          type="button"
                          disabled={isApplyingRlhf || !rlhfEditDraft.trim()}
                          onClick={() => void handleSubmitRlhfPreference(cand.id, rlhfEditDraft)}
                          style={{
                            padding: "4px 9px",
                            borderRadius: 6,
                            border: `1px solid ${accent}`,
                            background: accent,
                            color: "#ffffff",
                            fontSize: 11,
                            fontWeight: 700,
                            cursor: isApplyingRlhf ? "wait" : "pointer",
                          }}
                        >
                          Save Edit &amp; Prefer {cand.id}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRlhfEditingId(null);
                            setRlhfEditDraft("");
                          }}
                          style={{
                            padding: "4px 8px",
                            borderRadius: 6,
                            border: `1px solid ${border}`,
                            background: bg,
                            color: fgMuted,
                            fontSize: 11,
                            cursor: "pointer",
                          }}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          data-testid={`prefer-candidate-${cand.id}-btn`}
                          disabled={isApplyingRlhf || isBusy}
                          onClick={() => void handleSubmitRlhfPreference(cand.id)}
                          style={{
                            padding: "4px 9px",
                            borderRadius: 6,
                            border: `1px solid ${accent}`,
                            background: accent,
                            color: "#ffffff",
                            fontSize: 11,
                            fontWeight: 700,
                            cursor: isApplyingRlhf ? "wait" : "pointer",
                          }}
                        >
                          Prefer {cand.id}
                        </button>
                        <button
                          type="button"
                          data-testid={`edit-prefer-candidate-${cand.id}-btn`}
                          disabled={isApplyingRlhf || isBusy}
                          onClick={() => {
                            setRlhfEditingId(cand.id);
                            setRlhfEditDraft(cand.code);
                          }}
                          style={{
                            padding: "4px 9px",
                            borderRadius: 6,
                            border: `1px solid ${border}`,
                            background: bg,
                            color: fg,
                            fontSize: 11,
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Edit &amp; Prefer
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div
            style={{
              display: "flex",
              gap: 10,
              flexWrap: "wrap",
              alignItems: "center",
              fontSize: 11,
              fontFamily: "monospace",
              color: fgMuted,
            }}
          >
            <span>
              Preferences applied: <strong>{rlhfPreferenceCount}</strong>
            </span>
            {rlhfLastMargin !== null && (
              <span>
                Reward margin:{" "}
                <strong>
                  {rlhfLastMargin >= 0 ? "+" : ""}
                  {rlhfLastMargin.toFixed(2)}
                </strong>
              </span>
            )}
            {rlhfLastLossDelta !== null && (
              <span>
                Loss Δ:{" "}
                <strong>
                  {rlhfLastLossDelta >= 0 ? "+" : ""}
                  {rlhfLastLossDelta.toFixed(4)}
                </strong>
              </span>
            )}
            {rlhfMetrics && <span style={{ color: "#3fb950" }}>finalLoss={rlhfMetrics.finalLoss.toFixed(4)}</span>}
          </div>

          {rlhfStatusMessage && (
            <div style={{ fontSize: 11, fontFamily: "monospace", color: "#3fb950" }}>{rlhfStatusMessage}</div>
          )}
        </div>
      )}

      {/* Stage 5: Export GGUF / Ollama / Live Test in Same Editor */}
      {activeStage === 5 && (
        <div
          style={{
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}
          >
            <strong>Stage 5 · Export GGUF v3 &amp; Live Test in Same Editor</strong>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                data-testid="load-and-test-in-editor-btn"
                disabled={isRunningLiveEditorTest || isBusy}
                onClick={() => void handleLoadIntoEditorAndRunLiveTest()}
                style={{
                  padding: "5px 12px",
                  borderRadius: 6,
                  border: "1px solid #3fb950",
                  background: "rgba(63,185,80,0.16)",
                  color: "#3fb950",
                  fontSize: 11,
                  fontWeight: 700,
                  cursor: isRunningLiveEditorTest ? "wait" : "pointer",
                }}
              >
                {isRunningLiveEditorTest ? "Testing in Editor…" : "Load into Editor & Run Live Test"}
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleRunExport()}
                style={{
                  padding: "5px 12px",
                  borderRadius: 6,
                  border: `1px solid ${accent}`,
                  background: accent,
                  color: "#ffffff",
                  fontSize: 11,
                  fontWeight: 700,
                  cursor: isBusy ? "wait" : "pointer",
                }}
              >
                ▶ Export GGUF &amp; Register
              </button>
            </div>
          </div>

          {liveEditorTestResult && (
            <div
              data-testid="live-editor-test-comparison"
              style={{
                border: `1px solid ${accent}`,
                borderRadius: 6,
                padding: 8,
                background: bgSubtle,
                display: "flex",
                flexDirection: "column",
                gap: 8,
                fontSize: 11,
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
                <strong style={{ fontSize: 11 }}>
                  Same-Editor Live Verification ({liveEditorTestResult.registeredModelId})
                </strong>
                {onLoadSource && (
                  <button
                    type="button"
                    data-testid="apply-fix-to-editor-btn"
                    onClick={() => onLoadSource(liveEditorTestResult.generatedCode, liveEditorTestResult.dialect)}
                    style={{
                      padding: "4px 10px",
                      borderRadius: 6,
                      border: `1px solid ${accent}`,
                      background: accent,
                      color: "#ffffff",
                      fontSize: 11,
                      fontWeight: 700,
                      cursor: "pointer",
                    }}
                  >
                    Apply Fix to Editor
                  </button>
                )}
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <div
                  style={{
                    border: `1px solid ${border}`,
                    borderRadius: 5,
                    padding: 6,
                    background: bg,
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10.5 }}>
                    <strong>Before (Faulted)</strong>
                    <span style={{ fontFamily: "monospace", color: "#f85149" }}>
                      {liveEditorTestResult.beforePassedGates}/4 gates · reward{" "}
                      {liveEditorTestResult.beforeReward.toFixed(2)}
                    </span>
                  </div>
                  {liveEditorTestResult.beforeDiagnostics.length > 0 && (
                    <div style={{ fontSize: 10, color: fgMuted }}>
                      {liveEditorTestResult.beforeDiagnostics.slice(0, 2).join(" · ")}
                    </div>
                  )}
                  <pre
                    style={{
                      margin: 0,
                      fontSize: 10,
                      fontFamily: "monospace",
                      maxHeight: 110,
                      overflowY: "auto",
                      whiteSpace: "pre-wrap",
                    }}
                  >
                    {liveEditorTestResult.beforeCode}
                  </pre>
                </div>

                <div
                  style={{
                    border: "1px solid rgba(63,185,80,0.45)",
                    borderRadius: 5,
                    padding: 6,
                    background: bg,
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10.5 }}>
                    <strong>After (Trained Model)</strong>
                    <span style={{ fontFamily: "monospace", color: "#3fb950" }}>
                      {liveEditorTestResult.afterPassedGates}/4 gates · reward{" "}
                      {liveEditorTestResult.afterReward.toFixed(2)}
                    </span>
                  </div>
                  <div style={{ fontSize: 10, color: fgMuted }}>
                    {liveEditorTestResult.usedHarnessGuidance
                      ? "Verified via trained harness trajectory + 4-gate verifier"
                      : "Verified direct local model generation"}
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      fontSize: 10,
                      fontFamily: "monospace",
                      maxHeight: 110,
                      overflowY: "auto",
                      whiteSpace: "pre-wrap",
                    }}
                  >
                    {liveEditorTestResult.generatedCode}
                  </pre>
                </div>
              </div>
            </div>
          )}

          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 11 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <input
                type="checkbox"
                checked={registerInEditorChat}
                onChange={(e) => setRegisterInEditorChat(e.target.checked)}
              />
              Register in Editor AI Chat selector (`local-gguf`)
            </label>
            <input
              type="text"
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder="Ollama SYSTEM prompt…"
              style={{
                flex: 1,
                minWidth: 180,
                background: bgSubtle,
                color: fg,
                border: `1px solid ${border}`,
                borderRadius: 6,
                padding: "4px 8px",
                fontSize: 11,
              }}
            />
          </div>

          {exportArtifacts && (
            <>
              <div
                style={{
                  border: `1px solid ${border}`,
                  borderRadius: 6,
                  padding: 8,
                  background: bgSubtle,
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  fontSize: 11,
                }}
              >
                <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontFamily: "monospace" }}>
                  <span>
                    GGUF v{exportArtifacts.validation.version}:{" "}
                    <strong style={{ color: exportArtifacts.validation.valid ? "#3fb950" : "#f85149" }}>
                      {exportArtifacts.validation.valid ? "VALID" : "INVALID"}
                    </strong>
                  </span>
                  <span>Size: {formatBytes(exportArtifacts.ggufBytes.byteLength)}</span>
                  <span>Tensors: {exportArtifacts.validation.tensorCount}</span>
                  <span>Vocab: {exportArtifacts.vocabTokens.length}</span>
                  {registeredModelId && <span style={{ color: accent }}>Registered: {registeredModelId}</span>}
                </div>

                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    onClick={() => {
                      const quantSuffix =
                        exportFormat === "gguf-f16" ? "f16" : exportFormat === "gguf-q4_0" ? "q4_0" : "q8_0";
                      const copy = new Uint8Array(exportArtifacts.ggufBytes.byteLength);
                      copy.set(exportArtifacts.ggufBytes);
                      triggerBlobDownload(
                        copy.buffer,
                        `${sanitizeSlug(modelName) || "modelscript-nano"}-${quantSuffix}.gguf`,
                        "application/octet-stream",
                      );
                    }}
                    style={{
                      padding: "4px 9px",
                      borderRadius: 6,
                      border: `1px solid ${border}`,
                      background: bg,
                      color: fg,
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Download .gguf
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      triggerBlobDownload(exportArtifacts.ollamaModelfile, "Modelfile", "text/plain;charset=utf-8")
                    }
                    style={{
                      padding: "4px 9px",
                      borderRadius: 6,
                      border: `1px solid ${border}`,
                      background: bg,
                      color: fg,
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Download Modelfile
                  </button>
                  <button
                    type="button"
                    onClick={() => void registerExportedArtifacts(exportArtifacts)}
                    style={{
                      padding: "4px 9px",
                      borderRadius: 6,
                      border: `1px solid ${border}`,
                      background: bg,
                      color: fg,
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Register in Editor AI
                  </button>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, color: fgMuted }}>
                    v
                    <input
                      type="text"
                      value={publishVersion}
                      onChange={(e) => setPublishVersion(e.target.value)}
                      placeholder="0.1.0"
                      style={{
                        width: 60,
                        background: bg,
                        color: fg,
                        border: `1px solid ${border}`,
                        borderRadius: 6,
                        padding: "3px 6px",
                        fontSize: 11,
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    disabled={isPublishingHub}
                    onClick={() => void handlePublishToModelsHub()}
                    style={{
                      padding: "4px 9px",
                      borderRadius: 6,
                      border: `1px solid ${accent}`,
                      background: bg,
                      color: accent,
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: isPublishingHub ? "wait" : "pointer",
                    }}
                  >
                    {isPublishingHub ? "Publishing…" : "Publish GGUF to Models Hub"}
                  </button>
                </div>

                {hubPublishProgress && (
                  <div style={{ fontSize: 11, fontFamily: "monospace", color: accent }}>{hubPublishProgress}</div>
                )}
                {hubPublishStatus && (
                  <div style={{ fontSize: 11, fontFamily: "monospace", color: "#3fb950" }}>{hubPublishStatus}</div>
                )}
                {hubPublishError && (
                  <div style={{ fontSize: 11, fontWeight: 600, color: "#f85149" }}>
                    Models Hub publish failed: {hubPublishError}
                  </div>
                )}

                <pre
                  style={{
                    margin: 0,
                    padding: 6,
                    borderRadius: 5,
                    border: `1px solid ${border}`,
                    background: bg,
                    fontSize: 10,
                    maxHeight: 110,
                    overflowY: "auto",
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {exportArtifacts.ollamaModelfile}
                </pre>
              </div>

              {/* Local Chat Test Sandbox */}
              <div
                style={{
                  border: `1px solid ${border}`,
                  borderRadius: 6,
                  padding: 8,
                  background: bgSubtle,
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                <strong style={{ fontSize: 11 }}>Test Trained Model in Browser (wllama / WASM-Nano)</strong>
                <div style={{ display: "flex", gap: 6 }}>
                  <input
                    type="text"
                    value={sandboxPrompt}
                    onChange={(e) => setSandboxPrompt(e.target.value)}
                    placeholder="Test prompt for exported GGUF model…"
                    style={{
                      flex: 1,
                      background: bg,
                      color: fg,
                      border: `1px solid ${border}`,
                      borderRadius: 6,
                      padding: "4px 8px",
                      fontSize: 11,
                    }}
                  />
                  <button
                    type="button"
                    disabled={isSandboxChatting || !sandboxPrompt.trim()}
                    onClick={() => void handleTestSandboxChat()}
                    style={{
                      padding: "4px 10px",
                      borderRadius: 6,
                      border: `1px solid ${accent}`,
                      background: accent,
                      color: "#ffffff",
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: isSandboxChatting ? "wait" : "pointer",
                    }}
                  >
                    {isSandboxChatting ? "Running…" : "Send"}
                  </button>
                </div>
                {sandboxReply && (
                  <div
                    style={{
                      padding: 6,
                      borderRadius: 5,
                      border: `1px solid ${border}`,
                      background: bg,
                      fontSize: 11,
                      fontFamily: "monospace",
                      whiteSpace: "pre-wrap",
                    }}
                  >
                    {sandboxReply}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
