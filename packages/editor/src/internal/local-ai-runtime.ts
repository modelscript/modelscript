// SPDX-License-Identifier: AGPL-3.0-or-later

import { type BtxQuantProfile } from "@modelscript/runtime";

export interface BrowserPromptSession {
  prompt(input: string): Promise<string>;
}

interface BrowserLanguageModelFactory {
  create(options?: { systemPrompt?: string | undefined }): Promise<BrowserPromptSession>;
  availability?: (() => Promise<string>) | undefined;
  capabilities?: (() => Promise<{ available?: string | undefined }>) | undefined;
}

interface WindowWithBuiltInAi {
  ai?: { languageModel?: BrowserLanguageModelFactory | undefined };
  LanguageModel?: BrowserLanguageModelFactory | undefined;
}

export interface SharedWebLLMEngine {
  chat: {
    completions: {
      create(params: {
        messages: { role: "system" | "user" | "assistant"; content: string }[];
        temperature?: number;
        max_tokens?: number;
        stream?: false;
        extra_body?: Record<string, unknown>;
      }): Promise<{ choices?: { message?: { content?: string | null | undefined } }[] }>;
    };
  };
}

export interface BtxLocalModelHandle {
  packageName: string;
  baseSeedCid: string;
  quantProfile: BtxQuantProfile;
  backend: "webgpu-bmma" | "wasm-simd";
  overlayUrl: string;
}

export type BtxLocalModelEngine = { kind: "btx-bmma"; handle: BtxLocalModelHandle };

export type LocalModelStage = "pretrain" | "sft" | "rlvr" | "full";

export interface WllamaLocalModelRecord {
  modelId: string;
  modelName: string;
  ggufBytes: Uint8Array;
  quantFormat: "f16" | "q8_0" | "q4_0" | "lora";
  ollamaModelfile?: string | undefined;
  createdAtIso: string;
  recipeId?: string | undefined;
  version?: string | undefined;
  baseName?: string | undefined;
  stage?: LocalModelStage | undefined;
  dialect?: string | undefined;
  meanReward?: number | undefined;
  byteLength?: number | undefined;
}

export type LocalModelIndexEntry = Omit<WllamaLocalModelRecord, "ggufBytes">;

export const LOCAL_MODELS_STORAGE_KEY = "modelscript:local-models:v1";

export type WllamaLocalAiEngine = {
  kind: "wllama-gguf";
  engine: SharedWebLLMEngine;
  modelId: string;
  modelName: string;
};

export type SharedLocalAiEngine =
  | { kind: "webllm"; engine: SharedWebLLMEngine; model: string }
  | { kind: "prompt-api"; session: BrowserPromptSession }
  | WllamaLocalAiEngine;

interface WebLLMModelCandidate {
  modelId: string;
  requiresF16: boolean;
  wasmFiles: readonly string[];
}

const WEBLLM_MODEL_CANDIDATES: readonly WebLLMModelCandidate[] = [
  {
    modelId: "Qwen3-1.7B-q4f16_1-MLC",
    requiresF16: true,
    wasmFiles: ["Qwen3-1.7B-q4f16_1_cs1k-webgpu.wasm", "Qwen3-1.7B-q4f16_1-ctx4k_cs1k-webgpu.wasm"],
  },
  {
    modelId: "Qwen3-0.6B-q4f16_1-MLC",
    requiresF16: true,
    wasmFiles: ["Qwen3-0.6B-q4f16_1-ctx4k_cs1k-webgpu.wasm", "Qwen3-0.6B-q4f16_1_cs1k-webgpu.wasm"],
  },
  {
    modelId: "Qwen3-1.7B-q4f32_1-MLC",
    requiresF16: false,
    wasmFiles: ["Qwen3-1.7B-q4f32_1_cs1k-webgpu.wasm"],
  },
  {
    modelId: "Qwen3-0.6B-q4f32_1-MLC",
    requiresF16: false,
    wasmFiles: ["Qwen3-0.6B-q4f32_1_cs1k-webgpu.wasm"],
  },
];

let cachedBrowserSession: BrowserPromptSession | null = null;
let cachedWebLLM: SharedWebLLMEngine | null = null;
let cachedWebLLMModel = WEBLLM_MODEL_CANDIDATES[0]!.modelId;
let loadingPromise: Promise<SharedWebLLMEngine | null> | null = null;
let lastLocalAiError: string | null = null;

const localGgufModels = new Map<string, WllamaLocalModelRecord>();
const cachedWllamaEngines = new Map<string, WllamaLocalAiEngine>();
const wllamaLoadingPromises = new Map<string, Promise<WllamaLocalAiEngine | null>>();

export function isWebGpuAvailable(): boolean {
  return typeof navigator !== "undefined" && "gpu" in navigator;
}

export function isSharedLocalWebLLMLoaded(): boolean {
  return cachedWebLLM !== null;
}

export function isSharedLocalAiLoaded(): boolean {
  return cachedWebLLM !== null || cachedBrowserSession !== null || cachedWllamaEngines.size > 0;
}

export function getActiveWebLLMModelId(): string {
  return cachedWebLLMModel;
}

export function getLastLocalAiError(): string | null {
  return lastLocalAiError;
}

async function hasSelfHostedJson(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: "HEAD" });
    if (!res.ok) return false;
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    return ct.includes("json") && !ct.includes("text/html");
  } catch {
    return false;
  }
}

async function hasSelfHostedWasm(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: "HEAD" });
    if (!res.ok) return false;
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/html")) return false;
    return ct.includes("wasm") || ct.includes("octet-stream") || ct === "";
  } catch {
    return false;
  }
}

export async function getSharedBrowserBuiltInSession(systemPrompt: string): Promise<BrowserPromptSession | null> {
  if (typeof window === "undefined") return null;
  const win = window as Window & WindowWithBuiltInAi;
  const factory = win.ai?.languageModel || win.LanguageModel;
  if (!factory || typeof factory.create !== "function") return null;

  try {
    if (typeof factory.availability === "function") {
      const avail = await factory.availability();
      if (avail === "no" || avail === "unavailable") return null;
    } else if (typeof factory.capabilities === "function") {
      const caps = await factory.capabilities();
      if (caps?.available === "no") return null;
    }
    const session = await factory.create({ systemPrompt });
    cachedBrowserSession = session;
    return session;
  } catch {
    return null;
  }
}

export async function ensureSharedWebLLMEngine(onProgress?: (msg: string) => void): Promise<SharedWebLLMEngine | null> {
  if (cachedWebLLM) return cachedWebLLM;
  if (loadingPromise) return loadingPromise;
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    lastLocalAiError = "WebGPU is only available in a browser context.";
    return null;
  }

  const nav = navigator as Navigator & {
    gpu?: { requestAdapter(): Promise<{ features?: { has(name: string): boolean } } | null> };
  };
  if (!nav.gpu) {
    lastLocalAiError = "navigator.gpu is unavailable (WebGPU requires a supported browser over HTTPS or localhost).";
    return null;
  }

  loadingPromise = (async () => {
    try {
      const adapter = await nav.gpu!.requestAdapter();
      if (!adapter) {
        lastLocalAiError = "WebGPU requestAdapter() returned null (no compatible GPU adapter found).";
        return null;
      }

      const hasF16 = Boolean(adapter.features?.has?.("shader-f16"));
      const orderedCandidates = [
        ...WEBLLM_MODEL_CANDIDATES.filter((c) => (hasF16 ? c.requiresF16 : !c.requiresF16)),
        ...WEBLLM_MODEL_CANDIDATES.filter((c) => (hasF16 ? !c.requiresF16 : c.requiresF16)),
      ];

      onProgress?.("Loading local WebGPU model…");
      const webllm = await import("@mlc-ai/web-llm");
      const origin = window.location.origin;
      let attemptError: string | null = null;

      for (const candidate of orderedCandidates) {
        try {
          const prebuiltModel = webllm.prebuiltAppConfig.model_list.find((m) => m.model_id === candidate.modelId);
          let modelUrl = prebuiltModel?.model || `https://huggingface.co/mlc-ai/${candidate.modelId}`;
          let modelLibUrl = prebuiltModel?.model_lib || `${origin}/api/models/${candidate.wasmFiles[0]}`;
          let hasSelfHostedOverride = false;

          if (await hasSelfHostedJson(`${origin}/api/models/${candidate.modelId}/mlc-chat-config.json`)) {
            modelUrl = `${origin}/api/models/${candidate.modelId}`;
            hasSelfHostedOverride = true;
          }

          for (const wasmFile of candidate.wasmFiles) {
            const localWasmUrl = `${origin}/api/models/${wasmFile}`;
            if (await hasSelfHostedWasm(localWasmUrl)) {
              modelLibUrl = localWasmUrl;
              hasSelfHostedOverride = true;
              break;
            }
          }

          const engine = (await webllm.CreateMLCEngine(candidate.modelId, {
            initProgressCallback: (report: { text?: string }) => {
              if (report?.text) onProgress?.(report.text);
            },
            ...(hasSelfHostedOverride || !prebuiltModel
              ? {
                  appConfig: {
                    model_list: [
                      {
                        model: modelUrl,
                        model_id: candidate.modelId,
                        model_lib: modelLibUrl,
                        vram_required_MB: prebuiltModel?.vram_required_MB,
                        low_resource_required: prebuiltModel?.low_resource_required,
                        overrides: prebuiltModel?.overrides,
                      },
                    ],
                  },
                }
              : {}),
          })) as unknown as SharedWebLLMEngine;

          cachedWebLLM = engine;
          cachedWebLLMModel = candidate.modelId;
          lastLocalAiError = null;
          return engine;
        } catch (err) {
          attemptError = err instanceof Error ? err.message : String(err);
        }
      }

      lastLocalAiError = attemptError || "Failed to initialize any WebGPU model candidate.";
      return null;
    } catch (err) {
      lastLocalAiError = err instanceof Error ? err.message : String(err);
      return null;
    } finally {
      loadingPromise = null;
    }
  })();

  return loadingPromise;
}

export async function ensureSharedLocalAiEngine(
  onProgress?: (msg: string) => void,
  systemPrompt = "You are ModelScript AI, an engineering modeling assistant.",
): Promise<SharedLocalAiEngine | null> {
  const session = await getSharedBrowserBuiltInSession(systemPrompt);
  if (session) {
    lastLocalAiError = null;
    return { kind: "prompt-api", session };
  }
  const engine = await ensureSharedWebLLMEngine(onProgress);
  if (engine) {
    return { kind: "webllm", engine, model: cachedWebLLMModel };
  }
  return null;
}

const OPFS_GGUF_DIR_NAME = "modelscript-local-gguf";

interface OpfsGgufMetadata {
  modelId: string;
  modelName: string;
  quantFormat: WllamaLocalModelRecord["quantFormat"];
  ollamaModelfile?: string | undefined;
  createdAtIso: string;
  recipeId?: string | undefined;
  version?: string | undefined;
  baseName?: string | undefined;
  stage?: LocalModelStage | undefined;
  dialect?: string | undefined;
  meanReward?: number | undefined;
  byteLength?: number | undefined;
}

function getSafeLocalStorage(): Storage | null {
  try {
    if (typeof globalThis === "undefined") return null;
    const ls = (globalThis as { localStorage?: Storage | undefined }).localStorage;
    if (!ls || typeof ls.getItem !== "function" || typeof ls.setItem !== "function") return null;
    return ls;
  } catch {
    return null;
  }
}

function toIndexEntry(record: WllamaLocalModelRecord | LocalModelIndexEntry): LocalModelIndexEntry {
  const byteLength =
    typeof record.byteLength === "number"
      ? record.byteLength
      : "ggufBytes" in record && record.ggufBytes instanceof Uint8Array
        ? record.ggufBytes.byteLength
        : 0;
  return {
    modelId: record.modelId,
    modelName: record.modelName,
    quantFormat: record.quantFormat,
    ...(record.ollamaModelfile !== undefined ? { ollamaModelfile: record.ollamaModelfile } : {}),
    createdAtIso: record.createdAtIso,
    ...(record.recipeId !== undefined ? { recipeId: record.recipeId } : {}),
    ...(record.version !== undefined ? { version: record.version } : {}),
    ...(record.baseName !== undefined ? { baseName: record.baseName } : {}),
    ...(record.stage !== undefined ? { stage: record.stage } : {}),
    ...(record.dialect !== undefined ? { dialect: record.dialect } : {}),
    ...(record.meanReward !== undefined ? { meanReward: record.meanReward } : {}),
    byteLength,
  };
}

/**
 * Synchronously reads the versioned local model metadata index from `localStorage`.
 */
export function listLocalModelIndexSync(): LocalModelIndexEntry[] {
  const ls = getSafeLocalStorage();
  if (!ls) return [];
  try {
    const raw = ls.getItem(LOCAL_MODELS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is LocalModelIndexEntry => Boolean(item && typeof item === "object" && "modelId" in item))
      .sort((a, b) => String(b.createdAtIso ?? "").localeCompare(String(a.createdAtIso ?? "")));
  } catch {
    return [];
  }
}

function syncLocalModelIndexToStorage(entries: readonly (WllamaLocalModelRecord | LocalModelIndexEntry)[]): void {
  const ls = getSafeLocalStorage();
  if (!ls) return;
  try {
    const byId = new Map<string, LocalModelIndexEntry>();
    for (const item of entries) {
      byId.set(item.modelId, toIndexEntry(item));
    }
    const sorted = Array.from(byId.values()).sort((a, b) =>
      String(b.createdAtIso ?? "").localeCompare(String(a.createdAtIso ?? "")),
    );
    ls.setItem(LOCAL_MODELS_STORAGE_KEY, JSON.stringify(sorted));
  } catch {
    // Ignore quota or restricted storage errors.
  }
}

/**
 * Computes the next monotonically increasing version tag (`v1`, `v2`, ...) for a model base name
 * across both the in-memory registry and `localStorage` index.
 */
export function nextLocalModelVersion(baseName: string): string {
  const cleanBase = baseName.trim().toLowerCase();
  const seen = [...listLocalModelIndexSync(), ...Array.from(localGgufModels.values())];
  let maxVer = 0;
  for (const entry of seen) {
    const entryBase = (entry.baseName ?? "").trim().toLowerCase();
    const matchesBase =
      entryBase === cleanBase ||
      entry.modelId.toLowerCase().startsWith(`local-gguf/${cleanBase}@`) ||
      entry.modelId.toLowerCase().startsWith(`local-gguf/${cleanBase}:`);
    if (!matchesBase) continue;
    const match = /^v(\d+)$/i.exec(entry.version ?? "") ?? /@(v)?(\d+)(?::|$)/i.exec(entry.modelId);
    const numStr = match ? (match[2] ?? match[1]) : undefined;
    const num = numStr ? Number.parseInt(numStr, 10) : 1;
    if (Number.isFinite(num) && num > maxVer) {
      maxVer = num;
    }
  }
  return `v${maxVer + 1}`;
}

function encodeModelIdKey(modelId: string): string {
  const bytes = new TextEncoder().encode(modelId);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

async function getOpfsGgufDir(): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_GGUF_DIR_NAME, { create: true });
  } catch {
    return null;
  }
}

async function readOpfsGgufRecord(
  opfsDir: FileSystemDirectoryHandle,
  key: string,
): Promise<WllamaLocalModelRecord | null> {
  try {
    const metaHandle = await opfsDir.getFileHandle(`${key}.meta.json`, { create: false });
    const metaFile = await metaHandle.getFile();
    const meta = JSON.parse(await metaFile.text()) as OpfsGgufMetadata;
    const ggufHandle = await opfsDir.getFileHandle(`${key}.gguf`, { create: false });
    const ggufFile = await ggufHandle.getFile();
    const ggufBytes = new Uint8Array(await ggufFile.arrayBuffer());
    return {
      modelId: meta.modelId,
      modelName: meta.modelName,
      ggufBytes,
      quantFormat: meta.quantFormat,
      ollamaModelfile: meta.ollamaModelfile,
      createdAtIso: meta.createdAtIso,
      recipeId: meta.recipeId,
      version: meta.version,
      baseName: meta.baseName,
      stage: meta.stage,
      dialect: meta.dialect,
      meanReward: meta.meanReward,
      byteLength: meta.byteLength ?? ggufBytes.byteLength,
    };
  } catch {
    return null;
  }
}

/**
 * Registers a local GGUF model in the in-memory registry and persists it to OPFS when available.
 */
export async function registerLocalGgufModel(record: WllamaLocalModelRecord): Promise<WllamaLocalModelRecord> {
  const normalized: WllamaLocalModelRecord = {
    ...record,
    byteLength: record.byteLength ?? record.ggufBytes.byteLength,
  };
  localGgufModels.set(normalized.modelId, normalized);
  cachedWllamaEngines.delete(normalized.modelId);

  const opfsDir = await getOpfsGgufDir();
  if (opfsDir) {
    try {
      const key = encodeModelIdKey(normalized.modelId);
      const ggufHandle = await opfsDir.getFileHandle(`${key}.gguf`, { create: true });
      const ggufWritable = await ggufHandle.createWritable();
      await ggufWritable.write(new Uint8Array(normalized.ggufBytes));
      await ggufWritable.close();

      const meta: OpfsGgufMetadata = {
        modelId: normalized.modelId,
        modelName: normalized.modelName,
        quantFormat: normalized.quantFormat,
        ollamaModelfile: normalized.ollamaModelfile,
        createdAtIso: normalized.createdAtIso,
        recipeId: normalized.recipeId,
        version: normalized.version,
        baseName: normalized.baseName,
        stage: normalized.stage,
        dialect: normalized.dialect,
        meanReward: normalized.meanReward,
        byteLength: normalized.byteLength,
      };
      const metaHandle = await opfsDir.getFileHandle(`${key}.meta.json`, { create: true });
      const metaWritable = await metaHandle.createWritable();
      await metaWritable.write(JSON.stringify(meta));
      await metaWritable.close();
    } catch {
      // OPFS persistence is best-effort; in-memory registry remains authoritative.
    }
  }

  const merged = [...listLocalModelIndexSync(), ...Array.from(localGgufModels.values())];
  syncLocalModelIndexToStorage(merged);

  return normalized;
}

/**
 * Lists all registered local GGUF models (hydrating any persisted OPFS entries when available).
 */
export async function listLocalGgufModels(): Promise<WllamaLocalModelRecord[]> {
  let hydrated = false;
  const opfsDir = await getOpfsGgufDir();
  if (opfsDir) {
    try {
      const iterableDir = opfsDir as FileSystemDirectoryHandle & {
        entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
      };
      if (typeof iterableDir.entries === "function") {
        for await (const [name, handle] of iterableDir.entries()) {
          if (handle.kind !== "file" || !name.endsWith(".meta.json")) continue;
          const key = name.slice(0, -".meta.json".length);
          const record = await readOpfsGgufRecord(opfsDir, key);
          if (record && !localGgufModels.has(record.modelId)) {
            localGgufModels.set(record.modelId, record);
            hydrated = true;
          }
        }
      }
    } catch {
      // Ignore OPFS iteration errors and fall back to in-memory entries.
    }
  }
  const values = Array.from(localGgufModels.values()).sort((a, b) =>
    String(b.createdAtIso ?? "").localeCompare(String(a.createdAtIso ?? "")),
  );
  if (hydrated) {
    syncLocalModelIndexToStorage([...listLocalModelIndexSync(), ...values]);
  }
  return values;
}

/**
 * Retrieves a registered local GGUF model by `modelId` from memory or OPFS.
 */
export async function getLocalGgufModel(modelId: string): Promise<WllamaLocalModelRecord | null> {
  const existing = localGgufModels.get(modelId);
  if (existing) return existing;

  const opfsDir = await getOpfsGgufDir();
  if (!opfsDir) return null;

  const record = await readOpfsGgufRecord(opfsDir, encodeModelIdKey(modelId));
  if (record) {
    localGgufModels.set(record.modelId, record);
  }
  return record;
}

/**
 * Removes a local GGUF model from memory, engine cache, and OPFS (if present).
 */
export async function removeLocalGgufModel(modelId: string): Promise<boolean> {
  const hadMemory = localGgufModels.delete(modelId);
  cachedWllamaEngines.delete(modelId);
  wllamaLoadingPromises.delete(modelId);

  let hadOpfs = false;
  const opfsDir = await getOpfsGgufDir();
  if (opfsDir) {
    const key = encodeModelIdKey(modelId);
    for (const suffix of [".meta.json", ".gguf"]) {
      try {
        await opfsDir.removeEntry(`${key}${suffix}`);
        hadOpfs = true;
      } catch {
        // Ignore missing entries.
      }
    }
  }

  const prevIndex = listLocalModelIndexSync();
  const nextIndex = prevIndex.filter((entry) => entry.modelId !== modelId);
  const hadStorage = nextIndex.length !== prevIndex.length;
  syncLocalModelIndexToStorage(nextIndex);

  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("modelscript:local-gguf-updated", { detail: { modelId, removed: true } }));
  }

  return hadMemory || hadOpfs || hadStorage;
}

/**
 * Lazily initializes and caches a `wllama-gguf` engine for a registered local GGUF model.
 * Records errors into `lastLocalAiError` (accessible via `getLastLocalAiError()`).
 */
export async function ensureSharedWllamaEngine(
  modelId: string,
  createEngine: (record: WllamaLocalModelRecord) => Promise<SharedWebLLMEngine>,
): Promise<WllamaLocalAiEngine | null> {
  const cached = cachedWllamaEngines.get(modelId);
  if (cached) {
    lastLocalAiError = null;
    return cached;
  }

  const inFlight = wllamaLoadingPromises.get(modelId);
  if (inFlight) return inFlight;

  const loadPromise = (async (): Promise<WllamaLocalAiEngine | null> => {
    try {
      const record = await getLocalGgufModel(modelId);
      if (!record) {
        lastLocalAiError = `Local GGUF model '${modelId}' is not registered.`;
        return null;
      }
      const engine = await createEngine(record);
      const wrapped: WllamaLocalAiEngine = {
        kind: "wllama-gguf",
        engine,
        modelId: record.modelId,
        modelName: record.modelName,
      };
      cachedWllamaEngines.set(modelId, wrapped);
      lastLocalAiError = null;
      return wrapped;
    } catch (err) {
      lastLocalAiError = err instanceof Error ? err.message : String(err);
      return null;
    } finally {
      wllamaLoadingPromises.delete(modelId);
    }
  })();

  wllamaLoadingPromises.set(modelId, loadPromise);
  return loadPromise;
}
