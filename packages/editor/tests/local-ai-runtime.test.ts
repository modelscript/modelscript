// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ensureSharedWllamaEngine,
  getLastLocalAiError,
  getLocalGgufModel,
  isSharedLocalAiLoaded,
  listLocalGgufModels,
  registerLocalGgufModel,
  removeLocalGgufModel,
  type SharedLocalAiEngine,
  type SharedWebLLMEngine,
  type WllamaLocalModelRecord,
} from "../src/internal/local-ai-runtime.js";

function createMockEngine(replyText: string): SharedWebLLMEngine {
  return {
    chat: {
      completions: {
        create: async () => ({
          choices: [{ message: { content: replyText } }],
        }),
      },
    },
  };
}

describe("local-ai-runtime wllama GGUF registry and engine loader", () => {
  it("registers, lists, retrieves, caches wllama engine, and removes local GGUF models", async () => {
    const modelId = "test/nano-slm:q4_0";
    await removeLocalGgufModel(modelId);

    const record: WllamaLocalModelRecord = {
      modelId,
      modelName: "Nano SLM Q4_0",
      ggufBytes: new Uint8Array([0x47, 0x47, 0x55, 0x46]),
      quantFormat: "q4_0",
      ollamaModelfile: "FROM ./nano-slm.gguf",
      createdAtIso: "2026-11-29T00:00:00.000Z",
      recipeId: "recipe-nano-1",
    };

    await registerLocalGgufModel(record);

    const fetched = await getLocalGgufModel(modelId);
    assert.ok(fetched);
    assert.equal(fetched.modelId, modelId);
    assert.equal(fetched.modelName, "Nano SLM Q4_0");
    assert.deepEqual(fetched.ggufBytes, new Uint8Array([0x47, 0x47, 0x55, 0x46]));

    const listed = await listLocalGgufModels();
    assert.ok(listed.some((m) => m.modelId === modelId));

    let createCount = 0;
    const engine1 = await ensureSharedWllamaEngine(modelId, async () => {
      createCount++;
      return createMockEngine("ok");
    });
    assert.ok(engine1);
    assert.equal(engine1.kind, "wllama-gguf");
    assert.equal(engine1.modelId, modelId);
    assert.equal(engine1.modelName, "Nano SLM Q4_0");
    assert.equal(createCount, 1);
    assert.equal(isSharedLocalAiLoaded(), true);

    const asUnion: SharedLocalAiEngine = engine1;
    assert.equal(asUnion.kind, "wllama-gguf");

    // Second call returns cached engine without re-invoking createEngine
    const engine2 = await ensureSharedWllamaEngine(modelId, async () => {
      createCount++;
      return createMockEngine("should-not-run");
    });
    assert.equal(engine2, engine1);
    assert.equal(createCount, 1);

    const removed = await removeLocalGgufModel(modelId);
    assert.equal(removed, true);
    assert.equal(await getLocalGgufModel(modelId), null);
  });

  it("records errors in lastLocalAiError for unregistered models or factory failures", async () => {
    const missing = await ensureSharedWllamaEngine("missing-model", async () => createMockEngine("never"));
    assert.equal(missing, null);
    assert.ok(getLastLocalAiError()?.includes("missing-model"));

    const failId = "fail-model";
    await registerLocalGgufModel({
      modelId: failId,
      modelName: "Fail Model",
      ggufBytes: new Uint8Array([1, 2, 3]),
      quantFormat: "f16",
      createdAtIso: "2026-11-29T00:00:00.000Z",
    });
    try {
      const failed = await ensureSharedWllamaEngine(failId, async () => {
        throw new Error("WASM OOM");
      });
      assert.equal(failed, null);
      assert.equal(getLastLocalAiError(), "WASM OOM");
    } finally {
      await removeLocalGgufModel(failId);
    }
  });
});
