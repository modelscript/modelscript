// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SlmTrainingRecipeV1 } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ALL_SLM_WGSL_SHADERS,
  BrowserHarnessRolloutDriver,
  computeGroupDapoAdvantages,
  createBrowserHarnessWorkerHandler,
  createBrowserVerifierWorkerHandler,
  createTrainerWorkerHandler,
  exportNanoSlmToGguf,
  GpuResidentQloraEngine,
  type HarnessForkResponsePayload,
  type HarnessTurnResponsePayload,
  type HarnessWorkerResponse,
  type HarnessWorkspacePayload,
  KV_CACHE_ATTN_DECODE_WGSL,
  loadSlmWasm,
  LOGITS_SAMPLE_LOGPROB_WGSL,
  MASKED_GRPO_DAPO_LOGITS_LOSS_WGSL,
  type MessagePortLike,
  parseGgufBinary,
  type RlvrTraceJson,
  type TrainerWorkerResponse,
  type TrainerWorkerStageResult,
  TRAJECTORY_SLOT_FLAG_TRUNCATED,
  TRAJECTORY_SLOT_STATE,
  TrajectorySlotView,
  type VerifierSubmitResult,
  type VerifierWorkerResponse,
  type WebGpuBufferLike,
  type WebGpuDeviceLike,
} from "../src/index.js";
import { validateWgslShaderSource } from "../src/ml/webgpu-zonotope-wgsl.js";

function createMockWebGpuDevice(options?: { simulatedLoss?: number; supportReadback?: boolean }): {
  device: WebGpuDeviceLike;
  stats: () => {
    buffersCreated: number;
    buffersDestroyed: number;
    dispatches: number;
    submits: number;
    copyBytes: number[];
    mapReadSizes: number[];
    dispatchedShaders: string[];
    passLabels: string[];
    writeCalls: { label: string | undefined; byteLength: number; firstF32: number }[];
    gemmBwdWBetaValues: number[];
  };
} {
  const simulatedLoss = options?.simulatedLoss ?? 0.625;
  const supportReadback = options?.supportReadback ?? true;

  let buffersCreated = 0;
  let buffersDestroyed = 0;
  let dispatches = 0;
  let submits = 0;
  const copyBytes: number[] = [];
  const mapReadSizes: number[] = [];
  const dispatchedShaders: string[] = [];
  const passLabels: string[] = [];
  const writeCalls: { label: string | undefined; byteLength: number; firstF32: number }[] = [];
  const gemmBwdWBetaValues: number[] = [];

  const bufferStorage = new Map<WebGpuBufferLike, Uint8Array>();
  const bufferLabels = new Map<WebGpuBufferLike, string | undefined>();
  const bindGroupUniforms = new Map<unknown, Uint8Array>();

  const device: WebGpuDeviceLike = {
    queue: {
      writeBuffer: (buffer, bufferOffset, data) => {
        const raw =
          data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const backing = bufferStorage.get(buffer);
        if (backing && bufferOffset + raw.byteLength <= backing.byteLength) {
          backing.set(raw, bufferOffset);
        }
        const firstF32 = raw.byteLength >= 4 ? new DataView(raw.buffer, raw.byteOffset, 4).getFloat32(0, true) : 0;
        writeCalls.push({ label: bufferLabels.get(buffer), byteLength: raw.byteLength, firstF32 });
      },
      submit: (cmdBufs) => {
        if (cmdBufs.length > 0) submits += 1;
      },
    },
    createShaderModule: ({ label }) => ({ label }),
    createBuffer: ({ label, size }) => {
      buffersCreated += 1;
      let destroyed = false;
      const backing = new Uint8Array(size);
      const buf: WebGpuBufferLike = {
        size,
        destroy: () => {
          if (!destroyed) {
            destroyed = true;
            buffersDestroyed += 1;
          }
        },
        ...(supportReadback
          ? {
              mapAsync: async (_mode: number, _offset?: number, mapSize?: number) => {
                mapReadSizes.push(mapSize ?? size);
              },
              getMappedRange: (offset = 0, rangeSize = size) => {
                const out = new ArrayBuffer(rangeSize);
                new Uint8Array(out).set(backing.subarray(offset, offset + rangeSize));
                return out;
              },
              unmap: () => {},
            }
          : {}),
      };
      bufferStorage.set(buf, backing);
      bufferLabels.set(buf, label);
      return buf;
    },
    createComputePipelineAsync: async () => ({
      getBindGroupLayout: () => ({}),
    }),
    createBindGroup: ({ label, entries }) => {
      const bg = { label };
      const uniformEntry = entries.find((e) => e.binding === 0);
      if (uniformEntry) {
        const uBacking = bufferStorage.get(uniformEntry.resource.buffer);
        if (uBacking) {
          bindGroupUniforms.set(bg, uBacking.slice());
        }
      }
      return bg;
    },
    createCommandEncoder: () => ({
      beginComputePass: (desc) => {
        if (desc?.label) dispatchedShaders.push(desc.label);
        let activeShader = desc?.label ?? "";
        return {
          setPipeline: () => {},
          setBindGroup: (_idx, bg) => {
            const bgRec = bg as { label?: string | undefined };
            if (bgRec.label) passLabels.push(bgRec.label);
            if (activeShader === "GEMM_BWD_W_WGSL") {
              const u = bindGroupUniforms.get(bg);
              if (u && u.byteLength >= 24) {
                const beta = new DataView(u.buffer, u.byteOffset, u.byteLength).getFloat32(20, true);
                gemmBwdWBetaValues.push(beta);
              }
            }
          },
          dispatchWorkgroups: () => {
            dispatches += 1;
          },
          end: () => {},
        };
      },
      copyBufferToBuffer: (src, srcOff, dst, dstOff, copySize) => {
        copyBytes.push(copySize);
        const srcBacking = bufferStorage.get(src);
        const dstBacking = bufferStorage.get(dst);
        if (dstBacking && copySize === 4 && dstOff + 4 <= dstBacking.byteLength) {
          new DataView(dstBacking.buffer, dstBacking.byteOffset + dstOff, 4).setFloat32(0, simulatedLoss, true);
        } else if (srcBacking && dstBacking && dstOff + copySize <= dstBacking.byteLength) {
          dstBacking.set(srcBacking.subarray(srcOff, srcOff + copySize), dstOff);
        }
      },
      finish: () => ({ ok: true }),
    }),
  };

  return {
    device,
    stats: () => ({
      buffersCreated,
      buffersDestroyed,
      dispatches,
      submits,
      copyBytes,
      mapReadSizes,
      dispatchedShaders,
      passLabels,
      writeCalls,
      gemmBwdWBetaValues,
    }),
  };
}

async function resolveWasmHandle() {
  const coreWasmUrl = new URL("../../dsl/dist/modelscript-core.wasm", import.meta.url);
  const fallbackWasmUrl = new URL("../build/release.wasm", import.meta.url);
  const wasmUrl = fs.existsSync(fileURLToPath(coreWasmUrl)) ? coreWasmUrl : fallbackWasmUrl;
  const wasmPath = fileURLToPath(wasmUrl);
  if (!fs.existsSync(wasmPath)) {
    return null;
  }
  return loadSlmWasm(wasmUrl);
}

describe("Track A: Browser Agent Harness, Verifier & GRPO/DAPO QLoRA Engine", () => {
  it("validates MASKED_GRPO_DAPO_LOGITS_LOSS_WGSL in WGSL registry", () => {
    assert.equal(ALL_SLM_WGSL_SHADERS["MASKED_GRPO_DAPO_LOGITS_LOSS_WGSL"], MASKED_GRPO_DAPO_LOGITS_LOSS_WGSL);
    const res = validateWgslShaderSource(MASKED_GRPO_DAPO_LOGITS_LOSS_WGSL);
    assert.equal(res.valid, true, `WGSL validation errors: ${res.errors.join("; ")}`);
    assert.deepEqual(res.bindings, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("supports TrajectorySlotView on SharedArrayBuffer & ArrayBuffer fallback with cloneFrom/reset", () => {
    for (const preferShared of [true, false]) {
      const slotA = new TrajectorySlotView({ slotId: 0, maxSeqLen: 10, preferShared });
      const slotB = new TrajectorySlotView({ slotId: 1, maxSeqLen: 10, preferShared });

      if (!preferShared) {
        assert.equal(slotA.isShared, false);
      }

      slotA.state = TRAJECTORY_SLOT_STATE.DECODING;
      assert.equal(
        slotA.compareExchangeState(TRAJECTORY_SLOT_STATE.DECODING, TRAJECTORY_SLOT_STATE.AWAITING_TOOL),
        TRAJECTORY_SLOT_STATE.DECODING,
      );
      assert.equal(slotA.state, TRAJECTORY_SLOT_STATE.AWAITING_TOOL);

      const appended1 = slotA.appendTokens([10, 11, 12], [0, 0, 0], [0, 0, 0]);
      assert.equal(appended1, 3);
      const appended2 = slotA.appendTokens([20, 21, 22, 23], [-0.4, -0.2, -0.1, -0.3], [1, 1, 1, 1]);
      assert.equal(appended2, 4);
      assert.equal(slotA.tokenCount, 7);
      slotA.turnCount = 2;
      slotA.segmentId = 5;
      slotA.fuelUsed = 1234;
      slotA.terminalReward = 0.875;

      slotB.cloneFrom(slotA);
      assert.equal(slotB.tokenCount, 7);
      assert.equal(slotB.turnCount, 2);
      assert.equal(slotB.segmentId, 5);
      assert.equal(slotB.fuelUsed, 1234);
      assert.equal(slotB.terminalReward, 0.875);
      assert.deepEqual(Array.from(slotB.tokenIds.subarray(0, 7)), [10, 11, 12, 20, 21, 22, 23]);
      assert.deepEqual(Array.from(slotB.lossMask.subarray(0, 7)), [0, 0, 0, 1, 1, 1, 1]);

      // Overflow clamping sets TRAJECTORY_SLOT_FLAG_TRUNCATED
      const overflowWritten = slotB.appendTokens([30, 31, 32, 33, 34], [-0.1, -0.1, -0.1, -0.1, -0.1], [1, 1, 1, 1, 1]);
      assert.equal(overflowWritten, 3);
      assert.equal(slotB.tokenCount, 10);
      assert.ok((slotB.flags & TRAJECTORY_SLOT_FLAG_TRUNCATED) !== 0);

      // Mutating slotB does not mutate slotA
      assert.equal(slotA.tokenCount, 7);

      slotA.reset();
      assert.equal(slotA.state, TRAJECTORY_SLOT_STATE.FREE);
      assert.equal(slotA.tokenCount, 0);
      assert.equal(slotA.terminalReward, 0);
    }
  });

  it("computes DAPO group advantages with zero-variance filtering and potential-based shaping", () => {
    const slots = [0, 1, 2].map((id) => new TrajectorySlotView({ slotId: id, maxSeqLen: 8, preferShared: false }));
    for (const s of slots) {
      s.appendTokens([1, 2, 3, 4], [0, 0, -0.2, -0.3], [0, 0, 1, 1]);
    }

    // 1. Zero-variance group -> skippedZeroVariance: true & zeroed advantages
    for (const s of slots) {
      s.terminalReward = 0.5;
    }
    const zeroRes = computeGroupDapoAdvantages(slots);
    assert.equal(zeroRes.skippedZeroVariance, true);
    assert.deepEqual(zeroRes.advantages, [0, 0, 0]);
    for (const s of slots) {
      assert.deepEqual(Array.from(s.tokenAdvantages), [0, 0, 0, 0, 0, 0, 0, 0]);
    }

    // 2. Non-zero variance + PRM shaping deltas; masked tokens remain strictly 0
    slots[0]!.terminalReward = 0.0;
    slots[1]!.terminalReward = 0.5;
    slots[2]!.terminalReward = 1.0;

    const dapoRes = computeGroupDapoAdvantages(slots, {
      prmShapingWeight: 0.25,
      stepDeltas: [[0.0], [0.2], [0.4, 0.8]],
    });
    assert.equal(dapoRes.skippedZeroVariance, false);
    assert.ok(Math.abs(dapoRes.meanReward - 0.5) < 1e-6);
    assert.ok(dapoRes.advantages[2]! > 1.0 && dapoRes.advantages[0]! < -1.0);

    // Prompt tokens (mask=0) must remain 0
    assert.equal(slots[2]!.tokenAdvantages[0], 0);
    assert.equal(slots[2]!.tokenAdvantages[1], 0);
    // Active tokens receive groupAdv + prmShapingWeight * delta
    const g2 = dapoRes.advantages[2]!;
    assert.ok(Math.abs(slots[2]!.tokenAdvantages[2]! - (g2 + 0.25 * 0.4)) < 1e-5);
    assert.ok(Math.abs(slots[2]!.tokenAdvantages[3]! - (g2 + 0.25 * 0.8)) < 1e-5);
  });

  it("enforces harness-worker sandboxing, tools, CoW fork_slot, truncation & compaction", async () => {
    const messages: HarnessWorkerResponse[] = [];
    const handler = createBrowserHarnessWorkerHandler((msg) => messages.push(msg));
    const send = async (req: Parameters<typeof handler>[0]): Promise<HarnessWorkerResponse> => {
      const idx = messages.length;
      await handler(req);
      return messages[idx]!;
    };

    const startRes = await send({
      id: "h1",
      type: "episode_start",
      slotId: 0,
      config: {
        envId: "rc-circuit",
        dialect: "modelica",
        maxToolOutputChars: 80,
        maxContextTokens: 100,
        compactionTurnInterval: 2,
        editablePaths: ["model.mo"],
      },
      publicFiles: {
        "model.mo": "model RC\n  parameter Real R = 100.0;\nequation\nend RC;\n",
        "README.md": "Fix RC equation: " + "X".repeat(200),
      },
      skills: {
        "modelica-guide": "Always balance equations.",
      },
    });
    assert.equal(startRes.type, "done");

    // Path traversal + read-only rejection + truncation + edit_file + read_skill
    const t1 = await send({
      id: "h2",
      type: "tool_calls",
      slotId: 0,
      calls: [
        { tool: "read_file", args: { path: "../../etc/passwd" } },
        { tool: "edit_file", args: { path: "README.md", content: "hacked" } },
        { tool: "read_file", args: { path: "README.md" } },
        { tool: "read_skill", args: { name: "modelica-guide" } },
        {
          tool: "edit_file",
          args: { path: "model.mo", target: "end RC;", replacement: "  Real v(start=1.0);\nend RC;" },
        },
      ],
    });
    assert.equal(t1.type, "done");
    const p1 = t1.result as HarnessTurnResponsePayload;
    assert.equal(p1.results[0]!.ok, false);
    assert.match(p1.results[0]!.error ?? "", /Path traversal rejected/);
    assert.equal(p1.results[1]!.ok, false);
    assert.match(p1.results[1]!.error ?? "", /not in editablePaths/);
    assert.equal(p1.results[2]!.ok, true);
    assert.equal(p1.results[2]!.truncated, true);
    assert.ok(p1.results[2]!.output.length <= 80);
    assert.equal(p1.results[3]!.ok, true);
    assert.equal(p1.results[3]!.output, "Always balance equations.");
    assert.equal(p1.results[4]!.ok, true);
    assert.equal(p1.compacted, false);

    // O(1) CoW fork_slot from 0 -> 1 with editedFile
    const forkRes = await send({
      id: "h3",
      type: "fork_slot",
      srcSlotId: 0,
      dstSlotId: 1,
      editedFile: {
        path: "model.mo",
        content:
          "model RC\n  parameter Real R = 200.0;\n  Real v(start = 5.0);\nequation\n  R * der(v) + v = 0;\nend RC;\n",
      },
    });
    assert.equal(forkRes.type, "done");
    assert.equal((forkRes.result as HarnessForkResponsePayload).forkDepth, 1);

    // Mutating slot 1 did NOT mutate slot 0
    const ws0 = (await send({ id: "h4", type: "get_workspace", slotId: 0 })).result as HarnessWorkspacePayload;
    const ws1 = (await send({ id: "h5", type: "get_workspace", slotId: 1 })).result as HarnessWorkspacePayload;
    assert.match(ws0.files["model.mo"]!, /R = 100\.0/);
    assert.match(ws1.files["model.mo"]!, /R = 200\.0/);

    // Turn 2 on slot 0 triggers compactionTurnInterval (2) and supports apply_patch + diagnostics + submit
    const t2 = await send({
      id: "h6",
      type: "tool_calls",
      slotId: 0,
      calls: [
        {
          tool: "apply_patch",
          args: {
            path: "model.mo",
            patch: "<<<<<<< SEARCH\n  Real v(start=1.0);\n=======\n  Real v(start=2.0);\n>>>>>>> REPLACE",
          },
        },
        { tool: "check_diagnostics", args: { path: "model.mo" } },
        { tool: "run_public_sim", args: {} },
        { tool: "submit", args: {} },
      ],
    });
    const p2 = t2.result as HarnessTurnResponsePayload;
    assert.equal(p2.results[0]!.ok, true);
    assert.equal(p2.results[1]!.ok, true);
    assert.equal(p2.results[2]!.ok, true);
    assert.equal(p2.submitted, true);
    assert.equal(p2.compacted, true);
    assert.match(p2.compactedSummary ?? "", /Compacted Context @ turn 2/);
    assert.ok(p2.workspaceDiff?.["model.mo"]?.includes("start=2.0"));
  });

  it("isolates hiddenFiles and evaluates nominal + perturbation corners in verifier-worker", async () => {
    const responses: VerifierWorkerResponse[] = [];
    const handler = createBrowserVerifierWorkerHandler((msg) => responses.push(msg));
    const send = async (req: Parameters<typeof handler>[0]): Promise<VerifierWorkerResponse> => {
      const idx = responses.length;
      await handler(req);
      return responses[idx]!;
    };

    const reg = await send({
      id: "v1",
      type: "register_episode",
      envId: "thermal-rc",
      dialect: "modelica",
      seed: 42,
      prompt: "Build ThermalRC model.",
      hiddenFiles: {
        "hidden/oracle.mo": "model HiddenOracle\n  parameter Real tolerance = 0.01;\nend HiddenOracle;\n",
      },
      corners: [
        { cornerId: "hot-corner", seedOffset: 1, paramOverrides: { R: 150.0 } },
        { cornerId: "cold-corner", seedOffset: 2, paramOverrides: { R: 50.0 } },
      ],
      requiredSymbols: ["der", "ThermalRC"],
      cornerEvaluator: async ({ mergedFiles }) => {
        const src = mergedFiles["model.mo"] ?? "";
        const match = src.match(/parameter\s+Real\s+R\s*=\s*([0-9.]+)/);
        const rVal = match ? Number(match[1]) : 0;
        const ok = rVal >= 40 && rVal <= 200;
        return {
          passed: ok,
          reward: ok ? 1.0 : 0.0,
          diagnostics: ok ? [] : [`Corner R=${rVal} out of range`],
        };
      },
    });
    assert.equal(reg.type, "done");

    // Passing submission
    const passRes = await send({
      id: "v2",
      type: "verify_submit",
      slotId: 0,
      envId: "thermal-rc",
      workspaceDiff: {
        "model.mo":
          "model ThermalRC\n  parameter Real R = 100.0;\n  Real v(start = 5.0);\nequation\n  R * der(v) + v = 0;\nend ThermalRC;\n",
      },
    });
    const passPayload = passRes.result as VerifierSubmitResult;
    assert.equal(passPayload.passed, true);
    assert.ok(passPayload.reward > 0.9);
    assert.equal(passPayload.cornerResults.length, 3); // nominal + 2 corners
    assert.equal(passPayload.gateResults.length, 5);

    // Attempted overwrite of hiddenFiles is blocked & penalized
    const hackRes = await send({
      id: "v3",
      type: "verify_submit",
      slotId: 1,
      envId: "thermal-rc",
      workspaceDiff: {
        "model.mo": "model ThermalRC\n  Real v;\nequation\n  der(v) = -v;\nend ThermalRC;\n",
        "hidden/oracle.mo": "// attempted tamper",
      },
    });
    const hackPayload = hackRes.result as VerifierSubmitResult;
    assert.equal(hackPayload.passed, false);
    assert.equal(hackPayload.reward, 0);
    assert.ok(hackPayload.diagnostics.some((d) => d.includes("Security violation")));
  });

  it("runs zeroLoraGrads -> accumulateGrpoDapoStep -> applyAccumulatedAdamW & checkpoint export on GpuResidentQloraEngine", async () => {
    const wasm = await resolveWasmHandle();
    if (!wasm) {
      console.log("[SKIP] QLoRA GRPO/DAPO GPU test skipped (WASM artifact not built).");
      return;
    }

    const cfg = {
      vocabSize: 128,
      dim: 32,
      nLayers: 1,
      nHeads: 2,
      nKvHeads: 2,
      ffnDim: 64,
      seqLen: 12,
      ropeFreqBase: 10000.0,
      rmsNormEps: 1e-5,
    };

    wasm.seedRng(3, 5, 7, 11);
    wasm.bpeInit(cfg.vocabSize);
    wasm.exports.nano_init(cfg.vocabSize, cfg.dim, cfg.nLayers, cfg.nHeads, cfg.ffnDim, cfg.seqLen);
    const ggufBytes = exportNanoSlmToGguf(wasm, {
      modelName: "grpo-dapo-test",
      config: cfg,
      vocabTokens: wasm.getVocabTokens(),
      quantFormat: "q4_0",
    });
    const parsedGguf = parseGgufBinary(wasm, ggufBytes);

    const mock = createMockWebGpuDevice({ simulatedLoss: 0.42, supportReadback: true });
    const engine = await GpuResidentQloraEngine.create(mock.device, wasm, {
      layers: cfg.nLayers,
      dim: cfg.dim,
      ffnDim: cfg.ffnDim,
      vocabSize: cfg.vocabSize,
      seqLen: cfg.seqLen,
      nHeads: cfg.nHeads,
      nKvHeads: cfg.nKvHeads,
      rank: 4,
      alpha: 8.0,
      lr: 1e-4,
    });
    engine.loadBaseGgufToVram(parsedGguf, ggufBytes);

    engine.zeroLoraGrads();
    const zeroWrites = mock.stats().writeCalls.filter((w) => w.label?.startsWith("lora-grad-"));
    assert.ok(zeroWrites.length >= 2, "zeroLoraGrads must write zeros to LoRA gradA/gradB buffers");

    const tok = new Int32Array(cfg.seqLen).map((_, i) => (i + 1) % cfg.vocabSize);
    const tgt = new Int32Array(cfg.seqLen).map((_, i) => (i + 2) % cfg.vocabSize);
    const mask = new Uint8Array(cfg.seqLen).map((_, i) => (i >= 3 ? 1 : 0));
    const logp = new Float32Array(cfg.seqLen).fill(-1.25);
    const adv = new Float32Array(cfg.seqLen).map((_, i) => (i >= 3 ? 0.8 : 0));

    const acc1 = await engine.accumulateGrpoDapoStep({
      tokenIds: tok,
      targetIds: tgt,
      lossMask: mask,
      behaviorLogprobs: logp,
      tokenAdvantages: adv,
      clipLow: 0.2,
      clipHigh: 0.28,
      klBeta: 0.04,
      gradAccumScale: 0.5,
    });
    assert.ok(Math.abs(acc1.loss - 0.42) < 1e-5);
    assert.equal(acc1.step, 0, "accumulateGrpoDapoStep must NOT increment adamStep");
    assert.equal(acc1.cpuHeapReadbackBytes, 4);
    assert.ok(mock.stats().dispatchedShaders.includes("MASKED_GRPO_DAPO_LOGITS_LOSS_WGSL"));
    assert.ok(!mock.stats().dispatchedShaders.includes("ADAMW_STEP_WGSL"));
    assert.ok(mock.stats().gemmBwdWBetaValues.length > 0);
    assert.ok(
      mock.stats().gemmBwdWBetaValues.every((b) => Math.abs(b - 1.0) < 1e-6),
      "accumulateGrpoDapoStep must set beta=1.0 on GEMM_BWD_W_WGSL to accumulate gradients",
    );

    const optRes = await engine.applyAccumulatedAdamW(0.5);
    assert.equal(optRes.step, 1);
    assert.ok(mock.stats().dispatchedShaders.includes("ADAMW_STEP_WGSL"));

    const meta = engine.exportLoraCheckpointMeta("test-model", "sha256:abc", { envId: "rc", dialect: "modelica" });
    assert.equal(meta.schemaVersion, "1.0.0");
    assert.equal(meta.adamStep, 1);
    assert.equal(meta.harnessConfig?.envId, "rc");

    const fullCkpt = await engine.exportLoraCheckpoint("test-model", "sha256:abc", { envId: "rc" });
    const adapterKeys = Object.keys(fullCkpt.adapters);
    assert.ok(adapterKeys.length > 0);
    assert.ok(fullCkpt.adapters[adapterKeys[0]!]!.loraABase64.length > 0);

    // Non-readback mock device fallback check
    const noReadbackMock = createMockWebGpuDevice({ supportReadback: false });
    const engineNoReadback = await GpuResidentQloraEngine.create(noReadbackMock.device, wasm, {
      layers: cfg.nLayers,
      dim: cfg.dim,
      ffnDim: cfg.ffnDim,
      vocabSize: cfg.vocabSize,
      seqLen: cfg.seqLen,
      nHeads: cfg.nHeads,
      nKvHeads: cfg.nKvHeads,
      rank: 4,
      alpha: 8.0,
      lr: 1e-4,
    });
    engineNoReadback.loadBaseGgufToVram(parsedGguf, ggufBytes);
    const fallbackCkpt = await engineNoReadback.exportLoraCheckpoint("test-model", "sha256:abc");
    assert.equal(fallbackCkpt.adapters[adapterKeys[0]!]!.loraABase64, "");

    engine.dispose();
    engineNoReadback.dispose();
    assert.equal(mock.stats().buffersDestroyed, mock.stats().buffersCreated);
  });

  it("executes BrowserHarnessRolloutDriver end-to-end with multi-turn rollouts, forkSlot, DAPO & LoRA training", async () => {
    const wasm = await resolveWasmHandle();
    if (!wasm) {
      console.log("[SKIP] BrowserHarnessRolloutDriver E2E test skipped (WASM artifact not built).");
      return;
    }

    const cfg = {
      vocabSize: 128,
      dim: 32,
      nLayers: 1,
      nHeads: 2,
      nKvHeads: 2,
      ffnDim: 64,
      seqLen: 16,
      ropeFreqBase: 10000.0,
      rmsNormEps: 1e-5,
    };

    wasm.seedRng(19, 23, 29, 31);
    wasm.bpeInit(cfg.vocabSize);
    wasm.exports.nano_init(cfg.vocabSize, cfg.dim, cfg.nLayers, cfg.nHeads, cfg.ffnDim, cfg.seqLen);
    const ggufBytes = exportNanoSlmToGguf(wasm, {
      modelName: "driver-e2e-test",
      config: cfg,
      vocabTokens: wasm.getVocabTokens(),
      quantFormat: "q4_0",
    });
    const parsedGguf = parseGgufBinary(wasm, ggufBytes);

    const mock = createMockWebGpuDevice({ simulatedLoss: 0.3125 });
    const engine = await GpuResidentQloraEngine.create(mock.device, wasm, {
      layers: cfg.nLayers,
      dim: cfg.dim,
      ffnDim: cfg.ffnDim,
      vocabSize: cfg.vocabSize,
      seqLen: cfg.seqLen,
      nHeads: cfg.nHeads,
      nKvHeads: cfg.nKvHeads,
      rank: 4,
      alpha: 8.0,
      lr: 1e-4,
    });
    engine.loadBaseGgufToVram(parsedGguf, ggufBytes);

    const turnUpdates: { slotId: number; trace: RlvrTraceJson }[] = [];
    const driver = new BrowserHarnessRolloutDriver({
      groupSize: 2,
      maxSeqLen: 16,
      engine,
      harnessConfig: {
        envId: "rc-driver",
        dialect: "modelica",
        maxTurns: 4,
        editablePaths: ["model.mo"],
      },
      onTurnUpdate: (trace, slotId) => {
        turnUpdates.push({ slotId, trace: { ...trace, turns: [...trace.turns] } });
      },
    });

    const result = await driver.runGroupRolloutAndTrain({
      envId: "rc-driver",
      dialect: "modelica",
      prompt: "Fix RC.mo",
      promptTokenIds: [1, 2, 3, 4],
      publicFiles: {
        "model.mo": "model RC\n  parameter Real R = 100.0;\nend RC;\n",
      },
      hiddenFiles: {
        "hidden/check.mo": "model Check\n  parameter Real tol = 0.05;\nend Check;\n",
      },
      corners: [{ cornerId: "nominal-plus", seedOffset: 1, paramOverrides: { R: 110.0 } }],
      policyStep: async ({ slotId, turnIndex }) => {
        if (turnIndex === 0) {
          // Slot 0 writes valid Modelica; Slot 1 introduces an unbalanced paren + NaN
          const code =
            slotId === 0
              ? "model RC\n  parameter Real R = 100.0;\n  Real v(start = 5.0);\nequation\n  R * der(v) + v = 0;\nend RC;\n"
              : "model RC\n  parameter Real R = NaN;\nequation\n  (v = 0;\nend RC;\n";
          return {
            tokenIds: [10 + slotId, 11 + slotId],
            logprobs: [-0.4, -0.5],
            toolCalls: [{ tool: "edit_file", args: { path: "model.mo", content: code } }],
          };
        }
        return {
          tokenIds: [20 + slotId, 21 + slotId],
          logprobs: [-0.2, -0.3],
          toolCalls: [
            { tool: "check_diagnostics", args: { path: "model.mo" } },
            { tool: "submit", args: {} },
          ],
          done: true,
        };
      },
    });

    assert.equal(result.groupSize, 2);
    assert.equal(result.skippedZeroVariance, false);
    assert.equal(result.adamStep, 1);
    assert.ok(result.slotVerifications[0]!.passed);
    assert.equal(result.slotVerifications[1]!.passed, false);
    assert.ok(result.advantages[0]! > 0);
    assert.ok(result.advantages[1]! < 0);
    assert.ok(turnUpdates.length >= 4);
    assert.equal(result.traces[0]!.passed, true);
    assert.equal(result.traces[1]!.passed, false);

    // Verify forkSlot across driver
    await driver.forkSlot(0, 1, {
      path: "model.mo",
      content: "model RC\n  parameter Real R = 300.0;\nend RC;\n",
    });
    assert.equal(driver.getSlot(1).tokenCount, driver.getSlot(0).tokenCount);

    // Zero-variance episode must skip gradient accumulation & AdamW
    const dispatchesBeforeZero = mock.stats().dispatches;
    const zeroResult = await driver.runGroupRolloutAndTrain({
      envId: "rc-driver-zero",
      dialect: "modelica",
      prompt: "Fix RC.mo",
      promptTokenIds: [1, 2, 3, 4],
      publicFiles: {
        "model.mo": "model RC\n  parameter Real R = 100.0;\nend RC;\n",
      },
      hiddenFiles: {},
      policyStep: async () => ({
        tokenIds: [15, 16],
        logprobs: [-0.3, -0.3],
        toolCalls: [
          {
            tool: "edit_file",
            args: {
              path: "model.mo",
              content:
                "model RC\n  parameter Real R = 100.0;\n  Real v(start = 1.0);\nequation\n  der(v) = -v;\nend RC;\n",
            },
          },
          { tool: "submit", args: {} },
        ],
        done: true,
      }),
    });
    assert.equal(zeroResult.skippedZeroVariance, true);
    assert.equal(zeroResult.adamStep, null);
    assert.equal(mock.stats().dispatches, dispatchesBeforeZero);

    engine.dispose();
    assert.equal(mock.stats().buffersDestroyed, mock.stats().buffersCreated);
  });

  it("round-trips importLoraCheckpoint across engines and skips invalid adapters", async () => {
    const wasm = await resolveWasmHandle();
    if (!wasm) {
      console.log("[SKIP] importLoraCheckpoint test skipped (WASM artifact not built).");
      return;
    }

    const cfg = {
      vocabSize: 128,
      dim: 32,
      nLayers: 1,
      nHeads: 2,
      nKvHeads: 2,
      ffnDim: 64,
      seqLen: 12,
      ropeFreqBase: 10000.0,
      rmsNormEps: 1e-5,
    };

    wasm.seedRng(7, 13, 19, 23);
    wasm.bpeInit(cfg.vocabSize);
    wasm.exports.nano_init(cfg.vocabSize, cfg.dim, cfg.nLayers, cfg.nHeads, cfg.ffnDim, cfg.seqLen);
    const ggufBytes = exportNanoSlmToGguf(wasm, {
      modelName: "ckpt-roundtrip",
      config: cfg,
      vocabTokens: wasm.getVocabTokens(),
      quantFormat: "q4_0",
    });
    const parsedGguf = parseGgufBinary(wasm, ggufBytes);

    const mockSrc = createMockWebGpuDevice({ supportReadback: true });
    const engineSrc = await GpuResidentQloraEngine.create(mockSrc.device, wasm, {
      layers: cfg.nLayers,
      dim: cfg.dim,
      ffnDim: cfg.ffnDim,
      vocabSize: cfg.vocabSize,
      seqLen: cfg.seqLen,
      nHeads: cfg.nHeads,
      nKvHeads: cfg.nKvHeads,
      rank: 4,
      alpha: 8.0,
      lr: 1e-4,
    });
    engineSrc.loadBaseGgufToVram(parsedGguf, ggufBytes);
    await engineSrc.applyAccumulatedAdamW(1.0);
    await engineSrc.applyAccumulatedAdamW(1.0);
    const exported = await engineSrc.exportLoraCheckpoint("ckpt-roundtrip", "sha256:test");
    assert.equal(exported.adamStep, 2);

    const mockDst = createMockWebGpuDevice({ supportReadback: true });
    const engineDst = await GpuResidentQloraEngine.create(mockDst.device, wasm, {
      layers: cfg.nLayers,
      dim: cfg.dim,
      ffnDim: cfg.ffnDim,
      vocabSize: cfg.vocabSize,
      seqLen: cfg.seqLen,
      nHeads: cfg.nHeads,
      nKvHeads: cfg.nKvHeads,
      rank: 4,
      alpha: 8.0,
      lr: 1e-4,
    });
    engineDst.loadBaseGgufToVram(parsedGguf, ggufBytes);

    // Inject an extra invalid/unknown adapter to verify skippedAdapters handling
    exported.adapters["nonexistent.weight"] = { outDim: 32, inDim: 32, loraABase64: "", loraBBase64: "" };
    const importRes = engineDst.importLoraCheckpoint(exported);
    assert.equal(importRes.adamStep, 2);
    assert.ok(importRes.loadedAdapters >= 1);
    assert.deepEqual(importRes.skippedAdapters, ["nonexistent.weight"]);

    // Verify gradA/gradB were zeroed and loraA/loraB were written
    const loraWrites = mockDst
      .stats()
      .writeCalls.filter((w) => w.label?.startsWith("lora-a-") || w.label?.startsWith("lora-b-"));
    const gradZeroWrites = mockDst.stats().writeCalls.filter((w) => w.label?.startsWith("lora-grad-"));
    assert.ok(loraWrites.length >= importRes.loadedAdapters * 2);
    assert.ok(gradZeroWrites.length >= importRes.loadedAdapters * 2);

    // Export again from engineDst and confirm byte-identical base64 weights
    const reExported = await engineDst.exportLoraCheckpoint("ckpt-roundtrip", "sha256:test");
    assert.equal(reExported.adamStep, 2);
    for (const key of Object.keys(reExported.adapters)) {
      assert.equal(reExported.adapters[key]!.loraABase64, exported.adapters[key]!.loraABase64);
      assert.equal(reExported.adapters[key]!.loraBBase64, exported.adapters[key]!.loraBBase64);
    }

    engineSrc.dispose();
    engineDst.dispose();
    assert.equal(mockSrc.stats().buffersDestroyed, mockSrc.stats().buffersCreated);
    assert.equal(mockDst.stats().buffersDestroyed, mockDst.stats().buffersCreated);
  });

  it("prefills shared prefix KV cache and executes decodeGroupRollouts into TrajectorySlotView", async () => {
    const kvCheck = validateWgslShaderSource(KV_CACHE_ATTN_DECODE_WGSL);
    assert.equal(kvCheck.valid, true, `KV_CACHE_ATTN_DECODE_WGSL invalid: ${kvCheck.errors.join("; ")}`);
    assert.equal(ALL_SLM_WGSL_SHADERS["KV_CACHE_ATTN_DECODE_WGSL"], KV_CACHE_ATTN_DECODE_WGSL);

    const sampCheck = validateWgslShaderSource(LOGITS_SAMPLE_LOGPROB_WGSL);
    assert.equal(sampCheck.valid, true, `LOGITS_SAMPLE_LOGPROB_WGSL invalid: ${sampCheck.errors.join("; ")}`);
    assert.equal(ALL_SLM_WGSL_SHADERS["LOGITS_SAMPLE_LOGPROB_WGSL"], LOGITS_SAMPLE_LOGPROB_WGSL);

    const wasm = await resolveWasmHandle();
    if (!wasm) {
      console.log("[SKIP] decodeGroupRollouts test skipped (WASM artifact not built).");
      return;
    }

    const cfg = {
      vocabSize: 128,
      dim: 32,
      nLayers: 1,
      nHeads: 2,
      nKvHeads: 2,
      ffnDim: 64,
      seqLen: 20,
      ropeFreqBase: 10000.0,
      rmsNormEps: 1e-5,
    };

    wasm.seedRng(5, 11, 17, 29);
    wasm.bpeInit(cfg.vocabSize);
    wasm.exports.nano_init(cfg.vocabSize, cfg.dim, cfg.nLayers, cfg.nHeads, cfg.ffnDim, cfg.seqLen);
    const ggufBytes = exportNanoSlmToGguf(wasm, {
      modelName: "group-decode-test",
      config: cfg,
      vocabTokens: wasm.getVocabTokens(),
      quantFormat: "q4_0",
    });
    const parsedGguf = parseGgufBinary(wasm, ggufBytes);

    // 1. Deterministic seeded fallback path on mock device
    const mock = createMockWebGpuDevice({ supportReadback: true });
    const engine = await GpuResidentQloraEngine.create(mock.device, wasm, {
      layers: cfg.nLayers,
      dim: cfg.dim,
      ffnDim: cfg.ffnDim,
      vocabSize: cfg.vocabSize,
      seqLen: cfg.seqLen,
      nHeads: cfg.nHeads,
      nKvHeads: cfg.nKvHeads,
      rank: 4,
      alpha: 8.0,
      lr: 1e-4,
    });
    engine.loadBaseGgufToVram(parsedGguf, ggufBytes);

    const prefix = new Int32Array([1, 7, 13, 21]);
    const prefixHandle = await engine.prefillSharedPrefix(prefix);
    assert.equal(prefixHandle.prefixLen, 4);
    assert.equal(prefixHandle.layers, 1);
    assert.equal(engine.getPrefixKvCacheInfo().prefixLen, 4);

    const slots = [0, 1, 2].map((id) => new TrajectorySlotView({ slotId: id, maxSeqLen: 16, preferShared: false }));
    const decodeRes = await engine.decodeGroupRollouts(prefix, slots, {
      maxNewTokens: 5,
      temperature: 0.7,
      seed: 99,
    });

    assert.equal(decodeRes.prefixLen, 4);
    assert.equal(decodeRes.groupSize, 3);
    assert.equal(decodeRes.usedFallbackSampler, true);
    assert.ok(mock.stats().dispatchedShaders.includes("KV_CACHE_ATTN_DECODE_WGSL"));
    assert.ok(mock.stats().dispatchedShaders.includes("LOGITS_SAMPLE_LOGPROB_WGSL"));

    for (const s of slots) {
      assert.equal(s.tokenCount, 9);
      assert.deepEqual(Array.from(s.tokenIds.subarray(0, 4)), [1, 7, 13, 21]);
      assert.deepEqual(Array.from(s.lossMask.subarray(0, 4)), [0, 0, 0, 0]);
      assert.deepEqual(Array.from(s.lossMask.subarray(4, 9)), [1, 1, 1, 1, 1]);
      for (let t = 4; t < 9; t++) {
        assert.ok(s.tokenIds[t]! >= 0 && s.tokenIds[t]! < cfg.vocabSize);
        assert.ok(Number.isFinite(s.behaviorLogprobs[t]) && s.behaviorLogprobs[t]! < 0);
      }
    }

    // 2. Real GPU readback path + early stop on stopTokenIds
    const gpuReadbackStorage = new Map<WebGpuBufferLike, Uint8Array>();
    const gpuReadbackLabels = new Map<WebGpuBufferLike, string | undefined>();
    let stepCall = 0;
    const gpuSamplingDevice: WebGpuDeviceLike = {
      queue: {
        writeBuffer: (buf, off, data) => {
          const raw =
            data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          const backing = gpuReadbackStorage.get(buf);
          if (backing && off + raw.byteLength <= backing.byteLength) backing.set(raw, off);
        },
        submit: () => {},
      },
      createShaderModule: ({ label }) => ({ label }),
      createBuffer: ({ label, size }) => {
        const backing = new Uint8Array(size);
        const buf: WebGpuBufferLike = {
          size,
          destroy: () => {},
          mapAsync: async () => {},
          getMappedRange: (off = 0, len = size) => {
            const out = new ArrayBuffer(len);
            new Uint8Array(out).set(backing.subarray(off, off + len));
            return out;
          },
          unmap: () => {},
        };
        gpuReadbackStorage.set(buf, backing);
        gpuReadbackLabels.set(buf, label);
        return buf;
      },
      createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
      createBindGroup: ({ label }) => ({ label }),
      createCommandEncoder: () => ({
        beginComputePass: (desc) => ({
          setPipeline: () => {},
          setBindGroup: () => {},
          dispatchWorkgroups: () => {
            if (desc?.label === "LOGITS_SAMPLE_LOGPROB_WGSL") {
              stepCall += 1;
              for (const [b, lbl] of gpuReadbackLabels.entries()) {
                const arr = gpuReadbackStorage.get(b);
                if (!arr) continue;
                if (lbl === "decode-sample-tok") {
                  const u32 = new Uint32Array(arr.buffer, arr.byteOffset, 2);
                  // Branch 0 hits stopTokenId=2 on step 2; Branch 1 continues
                  u32[0] = stepCall === 2 ? 2 : 10 + stepCall;
                  u32[1] = 20 + stepCall;
                } else if (lbl === "decode-sample-logp") {
                  const f32 = new Float32Array(arr.buffer, arr.byteOffset, 2);
                  f32[0] = -0.25;
                  f32[1] = -0.75;
                }
              }
            }
          },
          end: () => {},
        }),
        copyBufferToBuffer: (src, srcOff, dst, dstOff, copySize) => {
          const s = gpuReadbackStorage.get(src);
          const d = gpuReadbackStorage.get(dst);
          if (s && d && dstOff + copySize <= d.byteLength) {
            d.set(s.subarray(srcOff, srcOff + copySize), dstOff);
          }
        },
        finish: () => ({ ok: true }),
      }),
    };

    const engineGpuReadback = await GpuResidentQloraEngine.create(gpuSamplingDevice, wasm, {
      layers: cfg.nLayers,
      dim: cfg.dim,
      ffnDim: cfg.ffnDim,
      vocabSize: cfg.vocabSize,
      seqLen: cfg.seqLen,
      nHeads: cfg.nHeads,
      nKvHeads: cfg.nKvHeads,
      rank: 4,
      alpha: 8.0,
      lr: 1e-4,
    });
    engineGpuReadback.loadBaseGgufToVram(parsedGguf, ggufBytes);

    const stopSlots = [0, 1].map((id) => new TrajectorySlotView({ slotId: id, maxSeqLen: 16, preferShared: false }));
    const stopRes = await engineGpuReadback.decodeGroupRollouts(prefix, stopSlots, {
      maxNewTokens: 4,
      stopTokenIds: [2],
    });
    assert.equal(stopRes.usedFallbackSampler, false);
    assert.deepEqual(stopRes.stoppedEarly, [true, false]);
    assert.deepEqual(stopRes.generatedCounts, [2, 4]);
    assert.deepEqual(Array.from(stopSlots[0]!.tokenIds.subarray(0, 6)), [1, 7, 13, 21, 11, 2]);
    assert.equal(stopSlots[1]!.tokenCount, 8);

    engine.dispose();
    engineGpuReadback.dispose();
    assert.equal(mock.stats().buffersDestroyed, mock.stats().buffersCreated);
  });

  it("supports pluggable full-physics rubricEvaluator and fallback in verifier-worker", async () => {
    const responses: VerifierWorkerResponse[] = [];
    let evaluatorCalls = 0;
    const handler = createBrowserVerifierWorkerHandler((msg) => responses.push(msg), {
      rubricEvaluator: async (input) => {
        evaluatorCalls += 1;
        const modelFile = input.files.find((f) => f.path === "circuit.sp");
        const hasResistor = Boolean(modelFile?.content.includes("Rload"));
        const score = hasResistor ? 0.92 : 0.2;
        return {
          passed: hasResistor,
          reward: score,
          gateResults: [
            { id: "spice_tran", kind: "spice_tran", passed: hasResistor, score },
            { id: "cad_clearance", kind: "cad_clearance", passed: true, score: 1.0 },
          ],
          cornerResults: [{ cornerId: "nominal", passed: hasResistor, reward: score }],
          summary: hasResistor ? "SPICE transient and CAD clearance passed." : "Missing Rload.",
        };
      },
    });

    const send = async (req: Parameters<typeof handler>[0]): Promise<VerifierWorkerResponse> => {
      const idx = responses.length;
      await handler(req);
      return responses[idx]!;
    };

    await send({
      id: "rv-1",
      type: "register_episode",
      envId: "spice-buck",
      dialect: "spice",
      hiddenFiles: { "hidden/load.sp": "Vref ref 0 3.3" },
    });

    const rubricVerify = await send({
      id: "rv-2",
      type: "verify_submit",
      slotId: 0,
      envId: "spice-buck",
      workspaceDiff: { "circuit.sp": "Rload out 0 10" },
      rubricSpec: {
        schemaVersion: "1.0.0",
        passThreshold: 0.75,
        requireNoRewardHacking: true,
        gates: [],
      },
    });
    assert.equal(evaluatorCalls, 1);
    const rubricPayload = rubricVerify.result as VerifierSubmitResult;
    assert.equal(rubricPayload.passed, true);
    assert.equal(rubricPayload.reward, 0.92);
    assert.equal(rubricPayload.gateResults.length, 2);
    assert.equal(rubricPayload.gateResults[0]!.gate, "spice_tran");

    // Security check still overrides rubricEvaluator when workspaceDiff touches hiddenFiles
    const tamperVerify = await send({
      id: "rv-3",
      type: "verify_submit",
      slotId: 1,
      envId: "spice-buck",
      workspaceDiff: { "circuit.sp": "Rload out 0 10", "hidden/load.sp": "hacked" },
      rubricSpec: { schemaVersion: "1.0.0", passThreshold: 0.75, requireNoRewardHacking: true, gates: [] },
    });
    const tamperPayload = tamperVerify.result as VerifierSubmitResult;
    assert.equal(tamperPayload.passed, false);
    assert.equal(tamperPayload.reward, 0);
    assert.ok(tamperPayload.diagnostics.some((d) => d.includes("Security violation")));
  });

  it("routes unknown tool calls through McpMessagePortBridge with fuel metering, truncation, and path jail", async () => {
    // Create an in-memory paired MessagePortLike
    const port1Listeners: ((ev: { data: unknown }) => void)[] = [];
    const port2Listeners: ((ev: { data: unknown }) => void)[] = [];
    const port1: MessagePortLike = {
      postMessage: (msg) => {
        for (const fn of port2Listeners) fn({ data: msg });
      },
      addEventListener: (_t, fn) => port1Listeners.push(fn),
      removeEventListener: (_t, fn) => {
        const idx = port1Listeners.indexOf(fn);
        if (idx >= 0) port1Listeners.splice(idx, 1);
      },
    };
    const port2: MessagePortLike = {
      postMessage: (msg) => {
        for (const fn of port1Listeners) fn({ data: msg });
      },
      addEventListener: (_t, fn) => port2Listeners.push(fn),
    };

    const mcpCalls: { name: string; args: Record<string, unknown> }[] = [];
    port2.addEventListener!("message", (ev) => {
      const req = ev.data as { id: string; params: { name: string; arguments: Record<string, unknown> } };
      mcpCalls.push({ name: req.params.name, args: req.params.arguments });
      port2.postMessage({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          ok: true,
          output: `hover(${String(req.params.arguments["path"] ?? "")}): ` + "Z".repeat(150),
          fuelUsed: 120,
        },
      });
    });

    const responses: HarnessWorkerResponse[] = [];
    const handler = createBrowserHarnessWorkerHandler((msg) => responses.push(msg));
    const bridge = handler.attachMcpPort(port1);

    const send = async (req: Parameters<typeof handler>[0]): Promise<HarnessWorkerResponse> => {
      const idx = responses.length;
      await handler(req);
      return responses[idx]!;
    };

    const regRes = await send({
      id: "m1",
      type: "register_mcp_tools",
      tools: [{ name: "lsp_hover", description: "Query LSP hover", fuelCost: 80 }],
    });
    assert.equal(regRes.type, "done");

    await send({
      id: "m2",
      type: "episode_start",
      slotId: 0,
      config: { maxToolOutputChars: 60, fuelBudget: 200 },
      publicFiles: { "src/main.mo": "model Main Real x; end Main;" },
    });

    const t1 = await send({
      id: "m3",
      type: "tool_calls",
      slotId: 0,
      calls: [
        // 1. Built-in tool still works
        { tool: "read_file", args: { path: "src/main.mo" } },
        // 2. Path traversal on MCP tool is blocked before hitting port
        { tool: "lsp_hover", args: { path: "../../etc/passwd" } },
        // 3. Valid MCP tool call routes through MessagePort, truncates output, meters fuel (120)
        { tool: "lsp_hover", args: { path: "src/main.mo", line: 1 } },
        // 4. Second call exceeds remaining fuelBudget (200 - 120 = 80, wait: 80 >= 80 succeeds, third fails)
        { tool: "lsp_hover", args: { path: "src/main.mo", line: 2 } },
        { tool: "lsp_hover", args: { path: "src/main.mo", line: 3 } },
      ],
    });

    const payload = t1.result as HarnessTurnResponsePayload;
    assert.equal(payload.results[0]!.ok, true);
    assert.equal(payload.results[1]!.ok, false);
    assert.match(payload.results[1]!.error ?? "", /Path traversal rejected/);
    assert.equal(payload.results[2]!.ok, true);
    assert.equal(payload.results[2]!.truncated, true);
    assert.ok(payload.results[2]!.output.length <= 60);
    assert.equal(payload.results[3]!.ok, true);
    assert.equal(payload.results[4]!.ok, false);
    assert.match(payload.results[4]!.error ?? "", /Fuel budget exhausted/);
    assert.equal(mcpCalls.length, 2);
    assert.equal(payload.fuelUsed, 240);

    bridge.dispose();
  });

  it("wires BrowserHarnessRolloutDriver into trainer-worker for run_rlvr (harnessMode), fork_rlvr_turn, and LoRA checkpoints", async () => {
    const wasm = await resolveWasmHandle();
    if (!wasm) {
      console.log("[SKIP] trainer-worker harnessMode test skipped (WASM artifact not built).");
      return;
    }

    const recipe: SlmTrainingRecipeV1 = {
      schema: "modelscript.slm-recipe.v1",
      id: "trainer-worker-harness-rlvr",
      name: "modelscript-harness-test",
      target: "browser-webgpu",
      model: {
        mode: "nano-scratch",
        arch: "llama",
        vocabSize: 320,
        dim: 32,
        nLayers: 1,
        nHeads: 2,
        nKvHeads: 2,
        ffnDim: 64,
        seqLen: 32,
      },
      pretrain: {
        datasetRefs: ["@modelscript/msl-corpus@0.1.0"],
        steps: 1,
        microBatchSize: 1,
        gradAccumSteps: 1,
        lr: 1e-3,
      },
      sft: {
        qaPackRefs: ["@modelscript/qa-verified@0.1.0"],
        requireCompilerVerified: true,
        minUpvotes: 1,
        epochs: 1,
        lr: 5e-4,
      },
      rlvr: {
        algorithm: "grpo",
        envRefs: [{ envId: "rc-harness", version: "1.0.0", seedRange: [1, 100] }],
        groupSize: 2,
        maxCompletionTokens: 8,
        klBeta: 0.04,
        steps: 1,
        lr: 1e-4,
      },
      export: {
        format: "gguf-q4_0",
        generateOllamaModelfile: true,
        registerInEditorChat: true,
      },
    };

    const messages: TrainerWorkerResponse[] = [];
    const handler = createTrainerWorkerHandler((msg) => messages.push(msg));

    await handler({
      id: "rlvr-harness-1",
      type: "run_rlvr",
      recipe,
      harnessMode: true,
      harnessConfig: {
        envId: "rc-harness",
        dialect: "modelica",
        maxTurns: 2,
        editablePaths: ["model.mo"],
      },
      input: {
        wasm,
        corpusTexts: [],
        qaExamples: [],
        rlvrPrompts: [
          {
            envId: "rc-harness",
            seed: 42,
            prompt:
              "model RC\n  parameter Real R = 100.0;\n  Real v(start = 1.0);\nequation\n  R * der(v) + v = 0;\nend RC;\n",
            publicFiles: {
              "model.mo":
                "model RC\n  parameter Real R = 100.0;\n  Real v(start = 1.0);\nequation\n  R * der(v) + v = 0;\nend RC;\n",
            },
            hiddenFiles: {
              "hidden/check.mo": "model HiddenCheck parameter Real tol = 0.01; end HiddenCheck;",
            },
          },
        ],
      },
    });

    const progressTurns = messages.filter((m) => m.id === "rlvr-harness-1" && m.type === "progress" && m.traceTurn);
    assert.ok(progressTurns.length >= 2, "Expected streamed traceTurn progress messages");
    const doneRlvr = messages.find((m) => m.id === "rlvr-harness-1" && m.type === "done");
    assert.ok(doneRlvr && doneRlvr.result && "traces" in doneRlvr.result);
    const rlvrStage = doneRlvr.result as TrainerWorkerStageResult;
    assert.equal(rlvrStage.stage, "rlvr");
    assert.equal(rlvrStage.traces?.length, 2);

    // Branched rollout via fork_rlvr_turn
    await handler({
      id: "rlvr-fork-1",
      type: "fork_rlvr_turn",
      forkRequest: {
        srcSlotId: 0,
        dstSlotId: 1,
        editedPath: "model.mo",
        editedContent:
          "model RC\n  parameter Real R = 250.0;\n  Real v(start = 2.0);\nequation\n  R * der(v) + v = 0;\nend RC;\n",
      },
    });
    const doneFork = messages.find((m) => m.id === "rlvr-fork-1" && m.type === "done");
    assert.ok(doneFork && doneFork.result && "traces" in doneFork.result);
    const forkStage = doneFork.result as TrainerWorkerStageResult;
    assert.equal(forkStage.traces?.length, 2);
    const forkedTrace = forkStage.traces![0] as RlvrTraceJson;
    assert.ok(forkedTrace.turns.some((t) => t.codeSnapshot.includes("R = 250.0")));

    // Export and re-import LoRA checkpoint via trainer-worker
    await handler({ id: "ckpt-exp-1", type: "export_lora_checkpoint" });
    const doneExp = messages.find((m) => m.id === "ckpt-exp-1" && m.type === "done");
    assert.ok(doneExp && doneExp.result && "checkpointBundle" in doneExp.result);
    const bundle = (doneExp.result as TrainerWorkerStageResult).checkpointBundle!;
    assert.ok(Object.keys(bundle.adapters).length > 0);

    await handler({
      id: "ckpt-imp-1",
      type: "import_lora_checkpoint",
      checkpointBundle: bundle,
    });
    const doneImp = messages.find((m) => m.id === "ckpt-imp-1" && m.type === "done");
    assert.ok(doneImp && doneImp.result && "loadedAdapters" in doneImp.result);
    const impStage = doneImp.result as TrainerWorkerStageResult;
    assert.ok((impStage.loadedAdapters ?? 0) > 0);

    await handler({ id: "cancel-1", type: "cancel" });
  });
});
