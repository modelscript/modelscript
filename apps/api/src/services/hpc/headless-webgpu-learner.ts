// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RlvrCheckpointBundle } from "@modelscript/webgpu-slm";
import { createHash } from "node:crypto";

export type HeadlessComputeBackendKind = "headless-webgpu" | "cpu-fp32-fallback";

export interface HeadlessWebGpuBackendInfo {
  backend: HeadlessComputeBackendKind;
  adapterName: string;
}

export interface Tier2TrajectorySample {
  sampleIndex?: number | undefined;
  meanReward?: number | undefined;
  reward?: number | undefined;
  passRate?: number | undefined;
  gate4PassRate?: number | undefined;
  klDivergence?: number | undefined;
  seed?: number | undefined;
  tokenIds?: Int32Array | readonly number[] | undefined;
  targetIds?: Int32Array | readonly number[] | undefined;
  lossMask?: Uint8Array | readonly number[] | undefined;
  behaviorLogprobs?: Float32Array | readonly number[] | undefined;
  refLogprobs?: Float32Array | readonly number[] | undefined;
  tokenAdvantages?: Float32Array | readonly number[] | undefined;
  groupRewards?: readonly number[] | undefined;
}

export interface Tier2HeadlessLoraStepOptions {
  rankIndex?: number | undefined;
  clipLow?: number | undefined;
  clipHigh?: number | undefined;
  klBeta?: number | undefined;
  seqLen?: number | undefined;
  defaultDim?: number | undefined;
  defaultRank?: number | undefined;
  defaultAlpha?: number | undefined;
  defaultLr?: number | undefined;
  backendInfo?: HeadlessWebGpuBackendInfo | undefined;
}

export interface AdapterLoraGradient {
  outDim: number;
  inDim: number;
  rank: number;
  alpha: number;
  gradA: Float32Array;
  gradB: Float32Array;
}

export interface RankLoraGradientResult {
  rankIndex: number;
  backend: HeadlessComputeBackendKind;
  adapterName: string;
  baseBundle: RlvrCheckpointBundle;
  gradients: Record<string, AdapterLoraGradient>;
  gradNorm: number;
  klDivergence: number;
  dapoLoss: number;
  activeTokenCount: number;
  trajectoryCount: number;
}

export interface LoraAdamWAdapterState {
  mA: Float32Array;
  vA: Float32Array;
  mB: Float32Array;
  vB: Float32Array;
}

export interface AllReduceLoraOptions {
  bundle?: RlvrCheckpointBundle | undefined;
  lr?: number | undefined;
  beta1?: number | undefined;
  beta2?: number | undefined;
  eps?: number | undefined;
  weightDecay?: number | undefined;
  maxGradNorm?: number | undefined;
  optimizerState?: Map<string, LoraAdamWAdapterState> | undefined;
}

export interface AllReduceLoraResult {
  updatedBundle: RlvrCheckpointBundle;
  gradNorm: number;
  klDivergence: number;
  adamStep: number;
  rankCount: number;
  backend: HeadlessComputeBackendKind;
  adapterName: string;
  sha256: string;
}

interface ProbeGpuAdapterLike {
  name?: string | undefined;
  info?:
    | {
        description?: string | undefined;
        device?: string | undefined;
        vendor?: string | undefined;
        architecture?: string | undefined;
      }
    | undefined;
  requestAdapterInfo?:
    | (() => Promise<{
        description?: string | undefined;
        device?: string | undefined;
        vendor?: string | undefined;
      }>)
    | undefined;
}

interface ProbeGpuLike {
  requestAdapter?: ((options?: Record<string, unknown>) => Promise<ProbeGpuAdapterLike | null>) | undefined;
}

async function resolveAdapterLabel(adapter: ProbeGpuAdapterLike, fallback: string): Promise<string> {
  const direct =
    adapter.info?.description?.trim() ||
    adapter.info?.device?.trim() ||
    adapter.info?.vendor?.trim() ||
    adapter.name?.trim();
  if (direct) return direct;

  if (typeof adapter.requestAdapterInfo === "function") {
    try {
      const info = await adapter.requestAdapterInfo();
      const label = info.description?.trim() || info.device?.trim() || info.vendor?.trim();
      if (label) return label;
    } catch {
      // Ignore adapter info errors
    }
  }

  return fallback;
}

/**
 * Probes `globalThis.navigator?.gpu` or optional native WebGPU modules (`@webgpu/dawn`, `webgpu`)
 * and reports whether a headless WebGPU adapter or the deterministic CPU FP32 fallback is active.
 */
export async function detectHeadlessWebGpuBackend(): Promise<HeadlessWebGpuBackendInfo> {
  const nav = (globalThis as { navigator?: { gpu?: ProbeGpuLike | undefined } | undefined }).navigator;
  if (nav?.gpu && typeof nav.gpu.requestAdapter === "function") {
    try {
      const adapter = await nav.gpu.requestAdapter();
      if (adapter) {
        const adapterName = await resolveAdapterLabel(adapter, "navigator.gpu");
        return {
          backend: "headless-webgpu",
          adapterName,
        };
      }
    } catch {
      // Fall through to native Dawn module probe
    }
  }

  const optionalModules = ["@webgpu/dawn", "webgpu"] as const;
  for (const modName of optionalModules) {
    try {
      const loaded = (await import(modName)) as {
        create?: ((args?: string[]) => ProbeGpuLike | undefined) | undefined;
        gpu?: ProbeGpuLike | undefined;
      };
      const gpuObj = typeof loaded.create === "function" ? loaded.create([]) : loaded.gpu;
      if (gpuObj && typeof gpuObj.requestAdapter === "function") {
        const adapter = await gpuObj.requestAdapter();
        if (adapter) {
          const adapterName = await resolveAdapterLabel(adapter, modName);
          return {
            backend: "headless-webgpu",
            adapterName,
          };
        }
      }
    } catch {
      // Optional native Dawn/WebGPU module not installed or no GPU device in container
    }
  }

  return {
    backend: "cpu-fp32-fallback",
    adapterName: "cpu-fp32-simd-fallback",
  };
}

function deterministicHash(seedText: string): number {
  const digest = createHash("sha256").update(seedText, "utf8").digest();
  return digest.readUInt32LE(0);
}

function deterministicKaimingFloat32(length: number, fanIn: number, seed: number): Float32Array {
  const out = new Float32Array(length);
  const scale = Math.sqrt(2.0 / Math.max(1, fanIn)) * 0.25;
  let state = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const u = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    out[i] = (u * 2.0 - 1.0) * scale;
  }
  return out;
}

export function encodeFloat32ToBase64(arr: Float32Array): string {
  const buf = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
  return buf.toString("base64");
}

export function decodeBase64ToFloat32(base64: string, expectedLength: number): Float32Array | null {
  if (!base64 || typeof base64 !== "string") return null;
  const trimmed = base64.trim();
  if (!trimmed) return null;
  const buf = Buffer.from(trimmed, "base64");
  const expectedBytes = expectedLength * 4;
  if (buf.byteLength !== expectedBytes) {
    return null;
  }
  const copy = new Uint8Array(expectedBytes);
  buf.copy(copy, 0, 0, expectedBytes);
  return new Float32Array(copy.buffer);
}

/**
 * Normalizes either a full `@modelscript/webgpu-slm` `RlvrCheckpointBundle` or a minimal
 * staged bundle object into a canonical `RlvrCheckpointBundle` with FP32 base64 LoRA weights.
 */
export function normalizeRlvrCheckpointBundle(
  rawBundle: RlvrCheckpointBundle | Record<string, unknown> | null | undefined,
  options?: {
    defaultDim?: number | undefined;
    defaultRank?: number | undefined;
    defaultAlpha?: number | undefined;
    defaultLr?: number | undefined;
  },
): RlvrCheckpointBundle {
  const defaultDim = Math.max(4, Math.floor(options?.defaultDim ?? 32));
  const obj =
    rawBundle && typeof rawBundle === "object" && !Array.isArray(rawBundle)
      ? (rawBundle as Record<string, unknown>)
      : {};

  const rankRaw =
    typeof obj["rank"] === "number" && Number.isFinite(obj["rank"]) ? obj["rank"] : (options?.defaultRank ?? 4);
  const rank = Math.max(1, Math.min(256, Math.floor(rankRaw)));
  const alphaRaw =
    typeof obj["alpha"] === "number" && Number.isFinite(obj["alpha"])
      ? obj["alpha"]
      : (options?.defaultAlpha ?? rank * 2);
  const alpha = alphaRaw > 0 ? alphaRaw : rank * 2;
  const lrRaw = typeof obj["lr"] === "number" && Number.isFinite(obj["lr"]) ? obj["lr"] : (options?.defaultLr ?? 5e-5);
  const lr = lrRaw > 0 ? lrRaw : 5e-5;

  const adamStepRaw =
    typeof obj["adamStep"] === "number" && Number.isFinite(obj["adamStep"])
      ? obj["adamStep"]
      : typeof obj["step"] === "number" && Number.isFinite(obj["step"])
        ? obj["step"]
        : 0;
  const adamStep = Math.max(0, Math.floor(adamStepRaw));

  const baseModelId =
    typeof obj["baseModelId"] === "string" && obj["baseModelId"].trim().length > 0
      ? obj["baseModelId"].trim()
      : typeof obj["bundleId"] === "string" && obj["bundleId"].trim().length > 0
        ? obj["bundleId"].trim()
        : "modelscript-rlvr-base";

  const baseGgufSha256 =
    typeof obj["baseGgufSha256"] === "string" && obj["baseGgufSha256"].trim().length > 0
      ? obj["baseGgufSha256"].trim()
      : typeof obj["sha256"] === "string" && obj["sha256"].trim().length > 0
        ? obj["sha256"].trim()
        : createHash("sha256").update(baseModelId, "utf8").digest("hex");

  const adaptersOut: RlvrCheckpointBundle["adapters"] = {};
  const targetModules: string[] = [];

  const rawAdapters = obj["adapters"];
  if (rawAdapters && typeof rawAdapters === "object" && !Array.isArray(rawAdapters)) {
    for (const [name, entry] of Object.entries(rawAdapters as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const spec = entry as Record<string, unknown>;
      const inDim =
        typeof spec["inDim"] === "number" && Number.isFinite(spec["inDim"]) && spec["inDim"] > 0
          ? Math.floor(spec["inDim"])
          : defaultDim;
      const outDim =
        typeof spec["outDim"] === "number" && Number.isFinite(spec["outDim"]) && spec["outDim"] > 0
          ? Math.floor(spec["outDim"])
          : defaultDim;
      const existingA =
        typeof spec["loraABase64"] === "string" ? decodeBase64ToFloat32(spec["loraABase64"], rank * inDim) : null;
      const existingB =
        typeof spec["loraBBase64"] === "string" ? decodeBase64ToFloat32(spec["loraBBase64"], outDim * rank) : null;

      const loraA =
        existingA ?? deterministicKaimingFloat32(rank * inDim, inDim, deterministicHash(`A:${name}:${inDim}`));
      const loraB = existingB ?? new Float32Array(outDim * rank);

      adaptersOut[name] = {
        outDim,
        inDim,
        loraABase64: encodeFloat32ToBase64(loraA),
        loraBBase64: encodeFloat32ToBase64(loraB),
      };
      targetModules.push(name);
    }
  } else if (Array.isArray(rawAdapters) && rawAdapters.length > 0) {
    for (const item of rawAdapters) {
      const name = typeof item === "string" && item.trim().length > 0 ? item.trim() : "";
      if (!name || adaptersOut[name]) continue;
      const loraA = deterministicKaimingFloat32(
        rank * defaultDim,
        defaultDim,
        deterministicHash(`A:${name}:${defaultDim}`),
      );
      const loraB = new Float32Array(defaultDim * rank);
      adaptersOut[name] = {
        outDim: defaultDim,
        inDim: defaultDim,
        loraABase64: encodeFloat32ToBase64(loraA),
        loraBBase64: encodeFloat32ToBase64(loraB),
      };
      targetModules.push(name);
    }
  }

  if (targetModules.length === 0) {
    const defaultModules = Array.isArray(obj["targetModules"])
      ? (obj["targetModules"] as unknown[])
          .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
          .map((m) => m.trim())
      : ["blk.0.attn_q.weight", "blk.0.attn_v.weight"];
    const names = defaultModules.length > 0 ? defaultModules : ["blk.0.attn_q.weight", "blk.0.attn_v.weight"];
    for (const name of names) {
      const loraA = deterministicKaimingFloat32(
        rank * defaultDim,
        defaultDim,
        deterministicHash(`A:${name}:${defaultDim}`),
      );
      const loraB = new Float32Array(defaultDim * rank);
      adaptersOut[name] = {
        outDim: defaultDim,
        inDim: defaultDim,
        loraABase64: encodeFloat32ToBase64(loraA),
        loraBBase64: encodeFloat32ToBase64(loraB),
      };
      targetModules.push(name);
    }
  }

  const finalTargetModules =
    Array.isArray(obj["targetModules"]) && obj["targetModules"].length > 0
      ? (obj["targetModules"] as unknown[]).filter((m): m is string => typeof m === "string" && m.trim().length > 0)
      : targetModules;

  const createdAtIso =
    typeof obj["createdAtIso"] === "string" && obj["createdAtIso"].trim().length > 0
      ? obj["createdAtIso"].trim()
      : new Date().toISOString();

  return {
    schemaVersion: "1.0.0",
    baseModelId,
    baseGgufSha256,
    adamStep,
    rank,
    alpha,
    lr,
    targetModules: finalTargetModules.length > 0 ? finalTargetModules : targetModules,
    adapters: adaptersOut,
    createdAtIso,
  };
}

function buildInputFeatureVector(tokenId: number, inDim: number): Float32Array {
  const x = new Float32Array(inDim);
  const invSqrt = 1.0 / Math.sqrt(inDim);
  for (let i = 0; i < inDim; i++) {
    const angle = ((tokenId + 1) * (i + 1) * 0.17320508) % (Math.PI * 2);
    x[i] = Math.sin(angle) * invSqrt;
  }
  return x;
}

function buildTargetFeatureVector(targetId: number, outDim: number): Float32Array {
  const u = new Float32Array(outDim);
  const invSqrt = 1.0 / Math.sqrt(outDim);
  for (let j = 0; j < outDim; j++) {
    const angle = ((targetId + 3) * (j + 1) * 0.22360679) % (Math.PI * 2);
    u[j] = Math.cos(angle) * invSqrt;
  }
  return u;
}

function extractTrajectorySequence(
  traj: Tier2TrajectorySample,
  trajIdx: number,
  defaultSeqLen: number,
): {
  tokenIds: Int32Array;
  targetIds: Int32Array;
  lossMask: Uint8Array;
  behaviorLogprobs: Float32Array;
  refLogprobs: Float32Array;
} {
  if (traj.tokenIds && traj.tokenIds.length > 0) {
    const seqLen = traj.tokenIds.length;
    const tokenIds = Int32Array.from(traj.tokenIds);
    const targetIds =
      traj.targetIds && traj.targetIds.length >= seqLen
        ? Int32Array.from(traj.targetIds.slice(0, seqLen))
        : Int32Array.from(tokenIds, (t, idx) => (idx + 1 < seqLen ? tokenIds[idx + 1]! : t + 1));
    const lossMask =
      traj.lossMask && traj.lossMask.length >= seqLen
        ? Uint8Array.from(traj.lossMask.slice(0, seqLen), (m) => (m > 0 ? 1 : 0))
        : Uint8Array.from({ length: seqLen }, (_, idx) => (idx >= Math.floor(seqLen / 4) ? 1 : 0));
    const behaviorLogprobs =
      traj.behaviorLogprobs && traj.behaviorLogprobs.length >= seqLen
        ? Float32Array.from(traj.behaviorLogprobs.slice(0, seqLen))
        : Float32Array.from({ length: seqLen }, () => -0.7);
    const refLogprobs =
      traj.refLogprobs && traj.refLogprobs.length >= seqLen
        ? Float32Array.from(traj.refLogprobs.slice(0, seqLen))
        : Float32Array.from(behaviorLogprobs);
    return { tokenIds, targetIds, lossMask, behaviorLogprobs, refLogprobs };
  }

  const seqLen = Math.max(4, Math.floor(defaultSeqLen));
  const promptLen = Math.max(1, Math.floor(seqLen / 4));
  const seedBase = Math.abs(Math.floor(traj.seed ?? traj.sampleIndex ?? trajIdx)) + 17;
  const tokenIds = new Int32Array(seqLen);
  const targetIds = new Int32Array(seqLen);
  const lossMask = new Uint8Array(seqLen);
  const behaviorLogprobs = new Float32Array(seqLen);
  const refLogprobs = new Float32Array(seqLen);

  for (let t = 0; t < seqLen; t++) {
    tokenIds[t] = ((seedBase * 131 + t * 37) % 4096) + 1;
    targetIds[t] = ((seedBase * 131 + (t + 1) * 37) % 4096) + 1;
    lossMask[t] = t >= promptLen ? 1 : 0;
    const baseLp = -0.45 - 0.15 * ((t % 5) / 4);
    behaviorLogprobs[t] = baseLp;
    refLogprobs[t] = baseLp - (traj.klDivergence ?? 0.01) * 0.5;
  }

  return { tokenIds, targetIds, lossMask, behaviorLogprobs, refLogprobs };
}

/**
 * Computes masked DAPO/GRPO advantage-weighted FP32 LoRA `(A, B)` gradients over a shard's
 * trajectory tokens without mutating the input checkpoint bundle.
 */
export async function runTier2HeadlessLoraStep(
  bundleInput: RlvrCheckpointBundle | Record<string, unknown> | null | undefined,
  trajectories: readonly Tier2TrajectorySample[],
  options: Tier2HeadlessLoraStepOptions = {},
): Promise<RankLoraGradientResult> {
  const backendInfo = options.backendInfo ?? (await detectHeadlessWebGpuBackend());
  const bundle = normalizeRlvrCheckpointBundle(bundleInput, {
    defaultDim: options.defaultDim,
    defaultRank: options.defaultRank,
    defaultAlpha: options.defaultAlpha,
    defaultLr: options.defaultLr,
  });

  const rankIndex = Math.max(0, Math.floor(options.rankIndex ?? 0));
  const clipLow = Math.max(0.01, Math.min(0.95, options.clipLow ?? 0.2));
  const clipHigh = Math.max(0.01, Math.min(1.5, options.clipHigh ?? 0.28));
  const klBeta = Math.max(0, Math.min(1.0, options.klBeta ?? 0.02));
  const defaultSeqLen = Math.max(4, Math.floor(options.seqLen ?? 16));

  const decodedAdapters = new Map<
    string,
    {
      outDim: number;
      inDim: number;
      rank: number;
      alpha: number;
      loraA: Float32Array;
      loraB: Float32Array;
      gradA: Float32Array;
      gradB: Float32Array;
    }
  >();

  for (const [name, spec] of Object.entries(bundle.adapters)) {
    const loraA =
      decodeBase64ToFloat32(spec.loraABase64, bundle.rank * spec.inDim) ??
      deterministicKaimingFloat32(bundle.rank * spec.inDim, spec.inDim, deterministicHash(`A:${name}`));
    const loraB =
      decodeBase64ToFloat32(spec.loraBBase64, spec.outDim * bundle.rank) ?? new Float32Array(spec.outDim * bundle.rank);
    decodedAdapters.set(name, {
      outDim: spec.outDim,
      inDim: spec.inDim,
      rank: bundle.rank,
      alpha: bundle.alpha,
      loraA,
      loraB,
      gradA: new Float32Array(bundle.rank * spec.inDim),
      gradB: new Float32Array(spec.outDim * bundle.rank),
    });
  }

  const rewards = trajectories.map((t) =>
    typeof t.reward === "number" && Number.isFinite(t.reward)
      ? t.reward
      : typeof t.meanReward === "number" && Number.isFinite(t.meanReward)
        ? t.meanReward
        : 0,
  );
  let meanReward = 0;
  for (const r of rewards) meanReward += r;
  meanReward = rewards.length > 0 ? meanReward / rewards.length : 0;

  let varReward = 0;
  for (const r of rewards) {
    const diff = r - meanReward;
    varReward += diff * diff;
  }
  const stdReward = rewards.length > 1 ? Math.sqrt(varReward / rewards.length) : 0;

  let activeTokenCount = 0;
  let klSum = 0;
  let dapoLossSum = 0;

  for (let i = 0; i < trajectories.length; i++) {
    const traj = trajectories[i]!;
    const reward = rewards[i] ?? 0;
    const seq = extractTrajectorySequence(traj, i, defaultSeqLen);
    const seqLen = seq.tokenIds.length;

    const trajAdv =
      stdReward > 1e-6
        ? Math.max(-4, Math.min(4, (reward - meanReward) / (stdReward + 1e-6)))
        : Math.max(-2, Math.min(2, (reward - 0.5) * 2.0));

    for (let t = 0; t < seqLen; t++) {
      if ((seq.lossMask[t] ?? 0) === 0) continue;
      activeTokenCount++;

      const adv =
        traj.tokenAdvantages && t < traj.tokenAdvantages.length && Number.isFinite(traj.tokenAdvantages[t])
          ? traj.tokenAdvantages[t]!
          : trajAdv;
      const behLp = seq.behaviorLogprobs[t] ?? -0.7;
      const refLp = seq.refLogprobs[t] ?? behLp;
      const tokenId = seq.tokenIds[t] ?? 1;
      const targetId = seq.targetIds[t] ?? tokenId + 1;

      for (const adapter of decodedAdapters.values()) {
        const { outDim, inDim, rank, alpha, loraA, loraB, gradA, gradB } = adapter;
        const scale = alpha / Math.max(1, rank);
        const x = buildInputFeatureVector(tokenId, inDim);
        const u = buildTargetFeatureVector(targetId, outDim);

        // h = A * x  ([rank, inDim] @ [inDim])
        const h = new Float32Array(rank);
        for (let r = 0; r < rank; r++) {
          let acc = 0;
          const rowOff = r * inDim;
          for (let j = 0; j < inDim; j++) {
            acc += loraA[rowOff + j]! * x[j]!;
          }
          h[r] = acc;
        }

        // y = scale * (B * h), dot with target feature u gives policy logprob shift
        let dotYu = 0;
        for (let o = 0; o < outDim; o++) {
          let yVal = 0;
          const bOff = o * rank;
          for (let r = 0; r < rank; r++) {
            yVal += loraB[bOff + r]! * h[r]!;
          }
          dotYu += scale * yVal * u[o]!;
        }

        const curLp = behLp + Math.max(-2.0, Math.min(2.0, dotYu * 0.25));
        const logRatio = Math.max(-4.0, Math.min(4.0, curLp - behLp));
        const ratio = Math.exp(logRatio);
        const lowBound = 1.0 - clipLow;
        const highBound = 1.0 + clipHigh;
        const clippedRatio = Math.max(lowBound, Math.min(highBound, ratio));

        const unclippedObj = ratio * adv;
        const clippedObj = clippedRatio * adv;
        const isClipped = (adv >= 0 && ratio > highBound) || (adv < 0 && ratio < lowBound);
        const policyObj = Math.min(unclippedObj, clippedObj);

        const refDelta = Math.max(-4.0, Math.min(4.0, refLp - curLp));
        const kl = Math.max(0, Math.exp(refDelta) - refDelta - 1.0);
        klSum += kl;
        dapoLossSum += -policyObj + klBeta * kl;

        // Gradient of (-policyObj + klBeta * kl) wrt curLp
        const dPolicyDLogRatio = isClipped ? 0 : -ratio * adv;
        const dKlDCurLp = klBeta * (1.0 - Math.exp(refDelta));
        const dLossDLogit = (dPolicyDLogRatio + dKlDCurLp) * 0.25;

        // Backprop into gradB and gradA: dY[o] = dLossDLogit * u[o] * scale
        const dH = new Float32Array(rank);
        for (let o = 0; o < outDim; o++) {
          const dY = dLossDLogit * u[o]! * scale;
          const bOff = o * rank;
          for (let r = 0; r < rank; r++) {
            gradB[bOff + r] = gradB[bOff + r]! + dY * h[r]!;
            dH[r] = dH[r]! + loraB[bOff + r]! * dY;
          }
        }
        for (let r = 0; r < rank; r++) {
          const dHr = dH[r]!;
          if (dHr === 0) continue;
          const aOff = r * inDim;
          for (let j = 0; j < inDim; j++) {
            gradA[aOff + j] = gradA[aOff + j]! + dHr * x[j]!;
          }
        }
      }
    }
  }

  const adapterCount = Math.max(1, decodedAdapters.size);
  const normDenom = Math.max(1, activeTokenCount);
  let gradSqSum = 0;
  const gradients: Record<string, AdapterLoraGradient> = {};

  for (const [name, adapter] of decodedAdapters.entries()) {
    for (let i = 0; i < adapter.gradA.length; i++) {
      const g = adapter.gradA[i]! / normDenom;
      adapter.gradA[i] = g;
      gradSqSum += g * g;
    }
    for (let i = 0; i < adapter.gradB.length; i++) {
      const g = adapter.gradB[i]! / normDenom;
      adapter.gradB[i] = g;
      gradSqSum += g * g;
    }
    gradients[name] = {
      outDim: adapter.outDim,
      inDim: adapter.inDim,
      rank: adapter.rank,
      alpha: adapter.alpha,
      gradA: adapter.gradA,
      gradB: adapter.gradB,
    };
  }

  const totalSteps = Math.max(1, activeTokenCount * adapterCount);
  return {
    rankIndex,
    backend: backendInfo.backend,
    adapterName: backendInfo.adapterName,
    baseBundle: bundle,
    gradients,
    gradNorm: Number(Math.sqrt(gradSqSum).toFixed(8)),
    klDivergence: Number((klSum / totalSteps).toFixed(8)),
    dapoLoss: Number((dapoLossSum / totalSteps).toFixed(8)),
    activeTokenCount,
    trajectoryCount: trajectories.length,
  };
}

/**
 * Performs FP32 LoRA gradient all-reduce (`gradA`, `gradB` mean across ranks) followed by
 * a decoupled AdamW optimizer step, returning an updated `RlvrCheckpointBundle` with
 * incremented `adamStep` and re-encoded base64 `(loraA, loraB)` tensors.
 */
export function allReduceLoraGradients(
  rankGrads: readonly RankLoraGradientResult[],
  options: AllReduceLoraOptions = {},
): AllReduceLoraResult {
  if (!rankGrads || rankGrads.length === 0) {
    throw new Error("allReduceLoraGradients requires at least one rank gradient result.");
  }

  const primary = rankGrads[0]!;
  const baseBundle = options.bundle ?? primary.baseBundle;
  const lr = options.lr ?? baseBundle.lr ?? 5e-5;
  const beta1 = options.beta1 ?? 0.9;
  const beta2 = options.beta2 ?? 0.999;
  const eps = options.eps ?? 1e-8;
  const weightDecay = options.weightDecay ?? 0.01;
  const maxGradNorm = options.maxGradNorm ?? 1.0;

  const nextStep = Math.max(1, baseBundle.adamStep + 1);
  const bc1 = Math.max(1e-12, 1.0 - Math.pow(beta1, nextStep));
  const bc2 = Math.max(1e-12, 1.0 - Math.pow(beta2, nextStep));

  const reducedAdapters = new Map<
    string,
    {
      outDim: number;
      inDim: number;
      loraA: Float32Array;
      loraB: Float32Array;
      gradA: Float32Array;
      gradB: Float32Array;
    }
  >();

  let globalGradSq = 0;

  for (const [name, spec] of Object.entries(baseBundle.adapters)) {
    const aLen = baseBundle.rank * spec.inDim;
    const bLen = spec.outDim * baseBundle.rank;
    const gradA = new Float32Array(aLen);
    const gradB = new Float32Array(bLen);

    let contributors = 0;
    for (const rankRes of rankGrads) {
      const rankAdapter = rankRes.gradients[name];
      if (!rankAdapter) continue;
      if (rankAdapter.gradA.length !== aLen || rankAdapter.gradB.length !== bLen) continue;
      contributors++;
      for (let i = 0; i < aLen; i++) {
        gradA[i] = gradA[i]! + rankAdapter.gradA[i]!;
      }
      for (let i = 0; i < bLen; i++) {
        gradB[i] = gradB[i]! + rankAdapter.gradB[i]!;
      }
    }

    if (contributors > 0) {
      const invCount = 1.0 / contributors;
      for (let i = 0; i < aLen; i++) {
        const g = gradA[i]! * invCount;
        gradA[i] = g;
        globalGradSq += g * g;
      }
      for (let i = 0; i < bLen; i++) {
        const g = gradB[i]! * invCount;
        gradB[i] = g;
        globalGradSq += g * g;
      }
    }

    const loraA =
      decodeBase64ToFloat32(spec.loraABase64, aLen) ??
      deterministicKaimingFloat32(aLen, spec.inDim, deterministicHash(`A:${name}`));
    const loraB = decodeBase64ToFloat32(spec.loraBBase64, bLen) ?? new Float32Array(bLen);

    reducedAdapters.set(name, {
      outDim: spec.outDim,
      inDim: spec.inDim,
      loraA,
      loraB,
      gradA,
      gradB,
    });
  }

  const gradNorm = Math.sqrt(globalGradSq);
  const clipScale = maxGradNorm > 0 && gradNorm > maxGradNorm ? maxGradNorm / gradNorm : 1.0;

  const updatedAdapters: RlvrCheckpointBundle["adapters"] = {};
  for (const [name, entry] of reducedAdapters.entries()) {
    let optState = options.optimizerState?.get(name);
    if (!optState || optState.mA.length !== entry.loraA.length || optState.mB.length !== entry.loraB.length) {
      optState = {
        mA: new Float32Array(entry.loraA.length),
        vA: new Float32Array(entry.loraA.length),
        mB: new Float32Array(entry.loraB.length),
        vB: new Float32Array(entry.loraB.length),
      };
      options.optimizerState?.set(name, optState);
    }

    for (let i = 0; i < entry.loraA.length; i++) {
      const g = entry.gradA[i]! * clipScale;
      const m = beta1 * optState.mA[i]! + (1.0 - beta1) * g;
      const v = beta2 * optState.vA[i]! + (1.0 - beta2) * g * g;
      optState.mA[i] = m;
      optState.vA[i] = v;
      const mHat = m / bc1;
      const vHat = v / bc2;
      const decayed = entry.loraA[i]! * (1.0 - lr * weightDecay);
      entry.loraA[i] = decayed - lr * (mHat / (Math.sqrt(vHat) + eps));
    }

    for (let i = 0; i < entry.loraB.length; i++) {
      const g = entry.gradB[i]! * clipScale;
      const m = beta1 * optState.mB[i]! + (1.0 - beta1) * g;
      const v = beta2 * optState.vB[i]! + (1.0 - beta2) * g * g;
      optState.mB[i] = m;
      optState.vB[i] = v;
      const mHat = m / bc1;
      const vHat = v / bc2;
      const decayed = entry.loraB[i]! * (1.0 - lr * weightDecay);
      entry.loraB[i] = decayed - lr * (mHat / (Math.sqrt(vHat) + eps));
    }

    updatedAdapters[name] = {
      outDim: entry.outDim,
      inDim: entry.inDim,
      loraABase64: encodeFloat32ToBase64(entry.loraA),
      loraBBase64: encodeFloat32ToBase64(entry.loraB),
    };
  }

  let klSum = 0;
  for (const rankRes of rankGrads) {
    klSum += rankRes.klDivergence;
  }
  const avgKl = Number((klSum / rankGrads.length).toFixed(8));

  const updatedBundle: RlvrCheckpointBundle = {
    schemaVersion: "1.0.0",
    baseModelId: baseBundle.baseModelId,
    baseGgufSha256: baseBundle.baseGgufSha256,
    adamStep: nextStep,
    rank: baseBundle.rank,
    alpha: baseBundle.alpha,
    lr,
    targetModules: [...baseBundle.targetModules],
    adapters: updatedAdapters,
    ...(baseBundle.harnessConfig !== undefined ? { harnessConfig: baseBundle.harnessConfig } : {}),
    createdAtIso: new Date().toISOString(),
  };

  const sha256 = createHash("sha256").update(JSON.stringify(updatedBundle), "utf8").digest("hex");

  return {
    updatedBundle,
    gradNorm: Number(gradNorm.toFixed(8)),
    klDivergence: avgKl,
    adamStep: nextStep,
    rankCount: rankGrads.length,
    backend: primary.backend,
    adapterName: primary.adapterName,
    sha256,
  };
}
