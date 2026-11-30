// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — OPFS & In-Memory Checkpoint Persistence.
 *
 * Persists `SlmCheckpointPayload` snapshots to the browser Origin Private File System
 * (`navigator.storage.getDirectory()`) when available, falling back cleanly to an
 * in-memory `Map` in Node.js or restricted worker environments.
 */

export interface SlmCheckpointPayload {
  version: 1;
  recipeId: string;
  stage: "pretrain" | "sft" | "rlvr" | "export";
  step: number;
  savedAtIso: string;
  loss?: number | undefined;
  weightsF32?: Float32Array | number[] | undefined;
  vocabTokens?: string[] | undefined;
  metadata?: Record<string, unknown> | undefined;
}

interface SerializedCheckpointEnvelope {
  __slmCheckpointEnvelope: 1;
  weightsIsFloat32Array: boolean;
  payload: Omit<SlmCheckpointPayload, "weightsF32"> & {
    weightsF32?: number[] | undefined;
  };
}

interface OpfsWritableLike {
  write(data: string): Promise<void>;
  close(): Promise<void>;
}

interface OpfsFileLike {
  text(): Promise<string>;
}

interface OpfsFileHandleLike {
  createWritable(): Promise<OpfsWritableLike>;
  getFile(): Promise<OpfsFileLike>;
}

interface OpfsDirectoryHandleLike {
  getDirectoryHandle(name: string, options?: { create?: boolean | undefined }): Promise<OpfsDirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean | undefined }): Promise<OpfsFileHandleLike>;
  removeEntry(name: string): Promise<void>;
}

interface NavigatorWithStorage {
  storage?:
    | {
        getDirectory?: (() => Promise<OpfsDirectoryHandleLike>) | undefined;
      }
    | undefined;
}

const OPFS_CHECKPOINT_DIR = "modelscript-slm-checkpoints";
const memoryCheckpointMap = new Map<string, string>();

function normalizeCheckpointFileName(key: string): string {
  const safe = key.replace(/[^A-Za-z0-9._-]+/g, "_");
  if (!safe) {
    throw new Error("Checkpoint key must be a non-empty string.");
  }
  return `${safe}.json`;
}

async function tryGetOpfsDir(create: boolean): Promise<OpfsDirectoryHandleLike | null> {
  const nav =
    typeof globalThis !== "undefined" ? (globalThis.navigator as NavigatorWithStorage | undefined) : undefined;
  const getDir = nav?.storage?.getDirectory;
  if (typeof getDir !== "function") {
    return null;
  }
  try {
    const root = await getDir.call(nav!.storage);
    return await root.getDirectoryHandle(OPFS_CHECKPOINT_DIR, { create });
  } catch {
    return null;
  }
}

function serializePayload(payload: SlmCheckpointPayload): string {
  const weightsIsFloat32Array = payload.weightsF32 instanceof Float32Array;
  const serializedWeights =
    payload.weightsF32 === undefined
      ? undefined
      : weightsIsFloat32Array
        ? Array.from(payload.weightsF32 as Float32Array)
        : [...payload.weightsF32];

  const envelope: SerializedCheckpointEnvelope = {
    __slmCheckpointEnvelope: 1,
    weightsIsFloat32Array,
    payload: {
      version: payload.version,
      recipeId: payload.recipeId,
      stage: payload.stage,
      step: payload.step,
      savedAtIso: payload.savedAtIso,
      ...(payload.loss !== undefined ? { loss: payload.loss } : {}),
      ...(serializedWeights !== undefined ? { weightsF32: serializedWeights } : {}),
      ...(payload.vocabTokens !== undefined ? { vocabTokens: [...payload.vocabTokens] } : {}),
      ...(payload.metadata !== undefined ? { metadata: payload.metadata } : {}),
    },
  };
  return JSON.stringify(envelope);
}

function deserializePayload(rawJson: string): SlmCheckpointPayload {
  const parsed = JSON.parse(rawJson) as SerializedCheckpointEnvelope | SlmCheckpointPayload;
  if (parsed && typeof parsed === "object" && "__slmCheckpointEnvelope" in parsed) {
    const env = parsed as SerializedCheckpointEnvelope;
    const p = env.payload;
    const weights =
      p.weightsF32 === undefined
        ? undefined
        : env.weightsIsFloat32Array
          ? Float32Array.from(p.weightsF32)
          : p.weightsF32;
    return {
      version: p.version,
      recipeId: p.recipeId,
      stage: p.stage,
      step: p.step,
      savedAtIso: p.savedAtIso,
      ...(p.loss !== undefined ? { loss: p.loss } : {}),
      ...(weights !== undefined ? { weightsF32: weights } : {}),
      ...(p.vocabTokens !== undefined ? { vocabTokens: p.vocabTokens } : {}),
      ...(p.metadata !== undefined ? { metadata: p.metadata } : {}),
    };
  }
  return parsed as SlmCheckpointPayload;
}

/**
 * Saves an SLM training checkpoint to OPFS when available, or an in-memory `Map` fallback.
 */
export async function saveCheckpoint(key: string, payload: SlmCheckpointPayload): Promise<void> {
  const fileName = normalizeCheckpointFileName(key);
  const encoded = serializePayload(payload);

  const opfsDir = await tryGetOpfsDir(true);
  if (opfsDir) {
    try {
      const fileHandle = await opfsDir.getFileHandle(fileName, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(encoded);
      await writable.close();
      return;
    } catch {
      // Fall back to in-memory store if OPFS write fails
    }
  }

  memoryCheckpointMap.set(fileName, encoded);
}

/**
 * Loads an SLM training checkpoint by key, returning `null` if absent.
 */
export async function loadCheckpoint(key: string): Promise<SlmCheckpointPayload | null> {
  const fileName = normalizeCheckpointFileName(key);

  const opfsDir = await tryGetOpfsDir(false);
  if (opfsDir) {
    try {
      const fileHandle = await opfsDir.getFileHandle(fileName, { create: false });
      const file = await fileHandle.getFile();
      const text = await file.text();
      return deserializePayload(text);
    } catch {
      // Fall through to memory store check
    }
  }

  const raw = memoryCheckpointMap.get(fileName);
  if (raw === undefined) return null;
  return deserializePayload(raw);
}

/**
 * Deletes an SLM training checkpoint from OPFS and the in-memory fallback store.
 */
export async function deleteCheckpoint(key: string): Promise<void> {
  const fileName = normalizeCheckpointFileName(key);
  memoryCheckpointMap.delete(fileName);

  const opfsDir = await tryGetOpfsDir(false);
  if (opfsDir) {
    try {
      await opfsDir.removeEntry(fileName);
    } catch {
      // Ignore missing entry
    }
  }
}
