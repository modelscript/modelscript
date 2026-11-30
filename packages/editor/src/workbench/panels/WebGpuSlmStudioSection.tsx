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
  deleteCheckpoint,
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
import { registerLocalGgufModel } from "../../internal/local-ai-runtime.js";

export interface WebGpuSlmStudioSectionProps {
  dialect: string;
  sourceCode: string;
  apiBaseUrl?: string | undefined;
  workerUrl?: string | URL | undefined;
  colorMode: "light" | "dark";
  onModelRegistered?: ((modelId: string) => void) | undefined;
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
}

export interface HubRlvrEnvItem {
  envId: string;
  version: string;
  name: string;
  modality: string;
  languages: string[];
  description?: string | undefined;
}

type SlmStageId = 1 | 2 | 3 | 4;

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

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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

export const WebGpuSlmStudioSection: React.FC<WebGpuSlmStudioSectionProps> = ({
  dialect,
  sourceCode,
  apiBaseUrl = "",
  workerUrl,
  colorMode,
  onModelRegistered,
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

  // Runtime & metrics state
  const wasmRef = useRef<SlmWasmHandle | null>(null);
  const trainerRef = useRef<WebGpuSlmTrainer | null>(null);
  const trainerKeyRef = useRef<string | null>(null);
  const trainerModelKeyRef = useRef<string | null>(null);
  const chatEngineRef = useRef<SlmSharedChatEngine | null>(null);
  const activeWorkerRef = useRef<{ id: string; worker: Worker | null; cancel: () => void } | null>(null);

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
        wasm = await loadSlmWasm();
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
      setDetectedBackend(existing.getBackend());
      setVramPlannedBytes(existing.getVramPlannedBytes());
      setCompiledShaders(existing.getCompiledShaderNames());
      return { wasm, trainer: existing };
    },
    [pretrainMetrics, recipe, recipeValidation, rlvrMetrics, sftMetrics],
  );

  const lossHistoryRef = useRef<number[]>([]);

  useEffect(() => {
    return () => {
      activeWorkerRef.current?.worker?.terminate();
      activeWorkerRef.current = null;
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

    const nextStage: SlmStageId = savedCheckpoint.stage === "pretrain" ? 2 : savedCheckpoint.stage === "sft" ? 3 : 4;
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
      const modelId = `local-gguf/${safeName}:${quantFormat}`;

      await registerLocalGgufModel({
        modelId,
        modelName: `${safeName} (${quantFormat})`,
        ggufBytes: artifacts.ggufBytes,
        quantFormat,
        ollamaModelfile: artifacts.ollamaModelfile,
        createdAtIso: new Date().toISOString(),
        recipeId: recipe.id,
      });

      setRegisteredModelId(modelId);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("modelscript:local-gguf-updated", { detail: { modelId } }));
      }
      onModelRegistered?.(modelId);
      return modelId;
    },
    [exportFormat, modelName, onModelRegistered, recipe.id],
  );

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
        setPackagesFetchStatus("Registry returned 0 packages — edit corpus directly or click Sync Editor Source.");
      } else {
        setPackagesFetchStatus(`Loaded ${parsed.length} registry package(s). Click a chip to append to corpus.`);
      }
    } catch (err) {
      setPackagesFetchStatus(
        `Registry offline (${err instanceof Error ? err.message : String(err)}) — edit corpus manually or sync editor source.`,
      );
    } finally {
      setIsFetchingPackages(false);
    }
  }, [cleanBaseUrl]);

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
      await persistStageCheckpoint("pretrain", metrics.steps, metrics.finalLoss, {
        backend: trainer.getBackend(),
        vramPlannedBytes: trainer.getVramPlannedBytes(),
        pretrainMetrics: metrics,
      });
      setStatusMessage(
        `Stage 1 complete: ${metrics.steps} steps · final loss ${metrics.finalLoss.toFixed(4)} · ${metrics.tokensProcessed} tokens`,
      );
      setActiveStage(2);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setStatusMessage(null);
    } finally {
      setIsBusy(false);
    }
  }, [corpusTexts, ensureWasmAndTrainer, handleProgress, persistStageCheckpoint]);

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
        setSftFetchStatus("API returned 0 verified Q&A items; keeping existing pack.");
        return;
      }
      setQaExamples(parsed);
      setSftFetchStatus(`Loaded ${parsed.length} verified Q&A example(s) from /api/v1/rlhf/sft-pack.`);
    } catch (err) {
      setSftFetchStatus(
        `Fetch unavailable (${err instanceof Error ? err.message : String(err)}) — using local verified seed examples.`,
      );
    } finally {
      setIsFetchingSft(false);
    }
  }, [cleanBaseUrl, dialect]);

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
      await persistStageCheckpoint("sft", metrics.steps, metrics.finalLoss, {
        backend: trainer.getBackend(),
        vramPlannedBytes: trainer.getVramPlannedBytes(),
        sftMetrics: metrics,
      });
      setStatusMessage(
        `Stage 2 complete: ${metrics.steps} steps · final loss ${metrics.finalLoss.toFixed(4)} · ${metrics.tokensProcessed} tokens`,
      );
      setActiveStage(3);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setStatusMessage(null);
    } finally {
      setIsBusy(false);
    }
  }, [ensureWasmAndTrainer, handleProgress, persistStageCheckpoint, qaExamples]);

  const buildVerifier = useCallback((): RlvrVerifierFn => {
    return createModelScriptRlvrVerifier({ dialect });
  }, [dialect]);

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

  const handleRunRlvr = useCallback(async () => {
    setIsBusy(true);
    setErrorMessage(null);
    setStatusMessage("Running Stage 3: GRPO RLVR Rollouts + Formal Verifier…");
    lossHistoryRef.current = [];
    setLossHistory([]);
    try {
      const { trainer } = await ensureWasmAndTrainer(false);
      const verifier = buildVerifier();
      const metrics = await trainer.runRlvrStage(rlvrPrompts, verifier, handleProgress);
      setRlvrMetrics(metrics);
      await persistStageCheckpoint("rlvr", metrics.steps, metrics.finalLoss, {
        backend: trainer.getBackend(),
        vramPlannedBytes: trainer.getVramPlannedBytes(),
        rlvrMetrics: metrics,
      });
      setStatusMessage(
        `Stage 3 complete: ${metrics.steps} steps · meanReward=${(metrics.meanReward ?? 0).toFixed(3)} · passRate=${Math.round((metrics.passRate ?? 0) * 100)}%`,
      );
      setActiveStage(4);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setStatusMessage(null);
    } finally {
      setIsBusy(false);
    }
  }, [buildVerifier, ensureWasmAndTrainer, handleProgress, persistStageCheckpoint, rlvrPrompts]);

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
        setRlvrEnvsStatus("No Hub RLVR environments found — using active editor dialect 4-gate verifier.");
      } else {
        setRlvrEnvsStatus(`Loaded ${parsed.length} Hub RLVR environment(s). Select one to bind recipe & prompt.`);
      }
    } catch (err) {
      setRlvrEnvsStatus(
        `RLVR Hub offline (${err instanceof Error ? err.message : String(err)}) — using local 4-gate verifier.`,
      );
    } finally {
      setIsFetchingRlvrEnvs(false);
    }
  }, [cleanBaseUrl]);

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

    const wasm = wasmRef.current ?? (await loadSlmWasm());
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
      setActiveStage(4);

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

  const stageDone: Record<SlmStageId, boolean> = {
    1: pretrainMetrics !== null,
    2: sftMetrics !== null,
    3: rlvrMetrics !== null,
    4: exportArtifacts !== null,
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
          </div>
        </div>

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

        {slurmStatus && <div style={{ fontSize: 11, fontFamily: "monospace", color: accent }}>{slurmStatus}</div>}
        {slurmScriptPreview && (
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

      {/* 4-Stage Stepper */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 6 }}>
        {(
          [
            [1, "1. Pre-Train Corpus"],
            [2, "2. Verified Q&A SFT"],
            [3, "3. RLVR Sandbox"],
            [4, "4. Export GGUF / Chat"],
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
            <span style={{ color: fgMuted }}>{corpusTexts.length} document(s)</span>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleRunPretrain()}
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
              ▶ Run Pre-Train
            </button>
          </div>

          {pretrainMetrics && (
            <div style={{ fontSize: 11, fontFamily: "monospace", color: "#3fb950" }}>
              Pre-train finished: {pretrainMetrics.steps} steps · meanLoss={pretrainMetrics.meanLoss.toFixed(4)} ·
              finalLoss=
              {pretrainMetrics.finalLoss.toFixed(4)} · {pretrainMetrics.elapsedMs}ms
            </div>
          )}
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
              {sftMetrics.finalLoss.toFixed(4)} · {sftMetrics.elapsedMs}ms
            </div>
          )}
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

          {rlvrMetrics && (
            <div style={{ fontSize: 11, fontFamily: "monospace", color: "#3fb950" }}>
              RLVR finished: {rlvrMetrics.steps} steps · meanReward={(rlvrMetrics.meanReward ?? 0).toFixed(3)} ·
              passRate=
              {Math.round((rlvrMetrics.passRate ?? 0) * 100)}% · finalLoss={rlvrMetrics.finalLoss.toFixed(4)}
            </div>
          )}
        </div>
      )}

      {/* Stage 4: Export GGUF / Ollama / Chat */}
      {activeStage === 4 && (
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
            <strong>Stage 4 · Export GGUF v3, Ollama Modelfile &amp; Local Chat</strong>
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
