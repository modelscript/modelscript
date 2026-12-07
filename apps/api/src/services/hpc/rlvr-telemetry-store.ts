// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RlvrCheckpointBundle } from "@modelscript/webgpu-slm";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type { RlvrCheckpointBundle };

export type RlvrCheckpointPayload = RlvrCheckpointBundle | Record<string, unknown>;

export type RlvrTelemetryStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface RlvrTelemetryEvent {
  seq: number;
  timestamp: string;
  runUid: string;
  shardIndex: number;
  step: number;
  scalingTier: string;
  meanReward: number;
  passRate: number;
  gate4PassRate: number;
  klDivergence: number;
  tokensPerSec: number;
  status: RlvrTelemetryStatus;
  sampleTrace?: unknown | undefined;
}

export interface RlvrTelemetryPublishInput {
  seq?: number | undefined;
  timestamp?: string | undefined;
  runUid: string;
  shardIndex: number;
  step: number;
  scalingTier: string;
  meanReward: number;
  passRate: number;
  gate4PassRate: number;
  klDivergence: number;
  tokensPerSec: number;
  status: RlvrTelemetryStatus;
  sampleTrace?: unknown | undefined;
}

export interface StoredCheckpointBundle {
  runUid: string;
  sha256: string;
  checkpointBundle: RlvrCheckpointPayload;
  savedAt: string;
  filePath: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_RLVR_CHECKPOINT_ROOT = path.resolve(__dirname, "../../../data/hpc-staging/rlvr-checkpoints");
const MAX_TELEMETRY_HISTORY = 512;

const telemetryEmitter = new EventEmitter();
telemetryEmitter.setMaxListeners(0);

const checkpointCache = new Map<string, StoredCheckpointBundle>();
const telemetryRingBuffers = new Map<string, RlvrTelemetryEvent[]>();
const telemetrySeqCounters = new Map<string, number>();

export function resolveRlvrCheckpointStagingRoot(rootOverride?: string): string {
  const configured =
    rootOverride?.trim() ||
    process.env["MSX_RLVR_CHECKPOINT_ROOT"]?.trim() ||
    process.env["MSX_RLVR_CHECKPOINT_DIR"]?.trim() ||
    process.env["RLVR_CHECKPOINT_ROOT"]?.trim() ||
    DEFAULT_RLVR_CHECKPOINT_ROOT;
  return path.resolve(configured);
}

export function sanitizeRunUid(runUid: string): string {
  const trimmed = typeof runUid === "string" ? runUid.trim() : "";
  if (!trimmed) {
    throw new Error("runUid must be a non-empty string.");
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_");
  if (!safe || safe === "." || safe === ".." || safe.includes("..")) {
    throw new Error(`Invalid runUid '${runUid}'.`);
  }
  return safe;
}

function resolveRunCheckpointPaths(
  runUid: string,
  rootOverride?: string,
): { safeRunUid: string; runDir: string; bundlePath: string; shaPath: string } {
  const root = resolveRlvrCheckpointStagingRoot(rootOverride);
  const safeRunUid = sanitizeRunUid(runUid);
  const runDir = path.resolve(root, safeRunUid);
  if (runDir !== root && !runDir.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Resolved checkpoint directory escapes staging root for '${runUid}'.`);
  }
  return {
    safeRunUid,
    runDir,
    bundlePath: path.join(runDir, "checkpoint-bundle.json"),
    shaPath: path.join(runDir, "checkpoint-bundle.sha256"),
  };
}

function writeFileAtomic(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

function telemetryChannelForRun(runUid: string): string {
  return `rlvr:telemetry:${runUid}`;
}

export function saveRunCheckpointBundle(
  runUid: string,
  bundle: RlvrCheckpointPayload,
  options?: { rootDir?: string | undefined },
): StoredCheckpointBundle {
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
    throw new Error("checkpointBundle must be a JSON object.");
  }

  const { safeRunUid, runDir, bundlePath, shaPath } = resolveRunCheckpointPaths(runUid, options?.rootDir);
  const serialized = JSON.stringify(bundle);
  const sha256 = createHash("sha256").update(serialized, "utf8").digest("hex");

  fs.mkdirSync(runDir, { recursive: true });
  writeFileAtomic(bundlePath, serialized);
  writeFileAtomic(shaPath, `${sha256}\n`);

  const stored: StoredCheckpointBundle = {
    runUid: runUid.trim(),
    sha256,
    checkpointBundle: JSON.parse(serialized) as RlvrCheckpointPayload,
    savedAt: new Date().toISOString(),
    filePath: bundlePath,
  };
  checkpointCache.set(`${runDir}:${safeRunUid}`, stored);
  return stored;
}

export function loadRunCheckpointBundle(
  runUid: string,
  options?: { rootDir?: string | undefined },
): StoredCheckpointBundle | null {
  const { safeRunUid, runDir, bundlePath, shaPath } = resolveRunCheckpointPaths(runUid, options?.rootDir);
  const cacheKey = `${runDir}:${safeRunUid}`;
  const cached = checkpointCache.get(cacheKey);
  if (cached && fs.existsSync(bundlePath)) {
    return {
      ...cached,
      checkpointBundle: JSON.parse(JSON.stringify(cached.checkpointBundle)) as RlvrCheckpointPayload,
    };
  }

  if (!fs.existsSync(bundlePath)) {
    return null;
  }

  const rawBytes = fs.readFileSync(bundlePath);
  const actualSha256 = createHash("sha256").update(rawBytes).digest("hex");
  if (fs.existsSync(shaPath)) {
    const expectedSha256 = fs.readFileSync(shaPath, "utf8").trim().toLowerCase();
    if (!expectedSha256 || expectedSha256 !== actualSha256) {
      throw new Error(
        `Checkpoint SHA-256 verification failed for '${runUid}': expected '${expectedSha256}', got '${actualSha256}'.`,
      );
    }
  }

  const parsed: unknown = JSON.parse(rawBytes.toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Corrupted checkpoint-bundle.json for '${runUid}': root value must be an object.`);
  }

  const stat = fs.statSync(bundlePath);
  const stored: StoredCheckpointBundle = {
    runUid: runUid.trim(),
    sha256: actualSha256,
    checkpointBundle: parsed as RlvrCheckpointPayload,
    savedAt: stat.mtime.toISOString(),
    filePath: bundlePath,
  };
  checkpointCache.set(cacheKey, stored);
  return {
    ...stored,
    checkpointBundle: JSON.parse(JSON.stringify(stored.checkpointBundle)) as RlvrCheckpointPayload,
  };
}

export function publishRlvrTelemetry(input: RlvrTelemetryPublishInput): RlvrTelemetryEvent {
  const runUid = typeof input.runUid === "string" ? input.runUid.trim() : "";
  if (!runUid) {
    throw new Error("Telemetry event requires a non-empty runUid.");
  }

  const prevSeq = telemetrySeqCounters.get(runUid) ?? 0;
  const candidateSeq =
    typeof input.seq === "number" && Number.isInteger(input.seq) && input.seq > prevSeq ? input.seq : prevSeq + 1;
  telemetrySeqCounters.set(runUid, candidateSeq);

  const event: RlvrTelemetryEvent = {
    seq: candidateSeq,
    timestamp:
      typeof input.timestamp === "string" && input.timestamp.trim().length > 0
        ? input.timestamp.trim()
        : new Date().toISOString(),
    runUid,
    shardIndex: Number.isFinite(input.shardIndex) ? Math.max(0, Math.floor(input.shardIndex)) : 0,
    step: Number.isFinite(input.step) ? Math.max(0, Math.floor(input.step)) : 0,
    scalingTier:
      typeof input.scalingTier === "string" && input.scalingTier.trim().length > 0
        ? input.scalingTier.trim()
        : "tier1-verifier-burst",
    meanReward: Number.isFinite(input.meanReward) ? input.meanReward : 0,
    passRate: Number.isFinite(input.passRate) ? input.passRate : 0,
    gate4PassRate: Number.isFinite(input.gate4PassRate) ? input.gate4PassRate : 0,
    klDivergence: Number.isFinite(input.klDivergence) ? input.klDivergence : 0,
    tokensPerSec: Number.isFinite(input.tokensPerSec) ? input.tokensPerSec : 0,
    status: input.status,
    ...(input.sampleTrace !== undefined ? { sampleTrace: input.sampleTrace } : {}),
  };

  let buffer = telemetryRingBuffers.get(runUid);
  if (!buffer) {
    buffer = [];
    telemetryRingBuffers.set(runUid, buffer);
  }
  buffer.push(event);
  if (buffer.length > MAX_TELEMETRY_HISTORY) {
    buffer.splice(0, buffer.length - MAX_TELEMETRY_HISTORY);
  }

  telemetryEmitter.emit(telemetryChannelForRun(runUid), event);
  return event;
}

export function getRlvrTelemetryHistory(runUid: string): RlvrTelemetryEvent[] {
  const trimmed = typeof runUid === "string" ? runUid.trim() : "";
  if (!trimmed) return [];
  const buffer = telemetryRingBuffers.get(trimmed);
  if (!buffer) return [];
  return buffer.map((ev) => ({ ...ev }));
}

export function subscribeRlvrTelemetry(runUid: string, fn: (event: RlvrTelemetryEvent) => void): () => void {
  const trimmed = typeof runUid === "string" ? runUid.trim() : "";
  if (!trimmed) {
    return () => {};
  }
  const channel = telemetryChannelForRun(trimmed);
  const listener = (ev: RlvrTelemetryEvent) => {
    fn({ ...ev });
  };
  telemetryEmitter.on(channel, listener);
  return () => {
    telemetryEmitter.off(channel, listener);
  };
}

export function clearRlvrTelemetryStoreForTest(options?: { removeDiskFiles?: boolean | undefined }): void {
  checkpointCache.clear();
  telemetryRingBuffers.clear();
  telemetrySeqCounters.clear();
  telemetryEmitter.removeAllListeners();

  if (options?.removeDiskFiles) {
    const root = resolveRlvrCheckpointStagingRoot();
    if (fs.existsSync(root)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}
