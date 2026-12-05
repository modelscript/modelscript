// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import test from "node:test";
import { SANDBOX_WORKER_CODE } from "../src/worker/sandbox-worker-code.js";
import type {
  WorkerOutgoingMessage,
  WorkerStageMessage,
  WorkerSuccessMessage,
  WorkerTaskRequest,
} from "../src/worker/worker-protocol.js";
import { runSandboxTask, terminateSandboxWorker } from "../src/worker/worker-runner.js";

test("Sandbox WebWorker Protocol & Parser Runner", async (t) => {
  await t.test("Worker script source compiles and contains message listener", () => {
    assert.ok(SANDBOX_WORKER_CODE.includes("self.onmessage"));
    assert.ok(SANDBOX_WORKER_CODE.includes("STAGE_UPDATE"));
    assert.ok(SANDBOX_WORKER_CODE.includes("SUCCESS"));
  });

  await t.test("Simulates background worker parsing on Simulink model payload", async () => {
    const messages: WorkerOutgoingMessage[] = [];

    // Mock worker context simulating browser WebWorker environment
    const mockSelf = {
      postMessage: (msg: WorkerOutgoingMessage) => {
        messages.push(msg);
      },
      onmessage: null as any,
    };

    // Execute sandbox worker code inside mock worker environment
    const runner = new Function("self", "performance", SANDBOX_WORKER_CODE);
    runner(mockSelf, performance);

    assert.strictEqual(typeof mockSelf.onmessage, "function");

    const sampleSimulinkModel = `
      <Model>
        <Block type="Gain" name="DirectFeedthrough_Gain" DirectFeedthrough="yes" />
        <Block type="Sum" name="Sum_Junction" />
        <Block type="Integrator" name="Integrator_Without_IC" />
        <Inport name="Unconnected_Port" />
      </Model>
    `;

    const request: WorkerTaskRequest = {
      id: "req_test_123",
      action: "lint",
      dialect: "simulink",
      content: sampleSimulinkModel,
    };

    mockSelf.onmessage({ data: request });

    // Assert stage updates were published progressively
    const stageUpdates = messages.filter((m): m is WorkerStageMessage => m.type === "STAGE_UPDATE");
    assert.ok(stageUpdates.length >= 3);
    assert.strictEqual(stageUpdates[0]?.stage, "reading");
    assert.strictEqual(stageUpdates[1]?.stage, "parsing");
    assert.strictEqual(stageUpdates[2]?.stage, "linting");

    // Assert final success output
    const successMsg = messages.find((m): m is WorkerSuccessMessage => m.type === "SUCCESS");
    assert.ok(successMsg);
    assert.strictEqual(successMsg.id, "req_test_123");
    assert.ok(successMsg.durationMs >= 0);

    const diagnostics = successMsg.result.diagnostics;
    assert.ok(Array.isArray(diagnostics));

    // Verify rules triggered by worker heuristics with real extracted block names and spans
    const algLoopDiag = diagnostics.find((d: any) => d.code === "M7202");
    const unconnPortDiag = diagnostics.find((d: any) => d.code === "M7201");
    const missingIcDiag = diagnostics.find((d: any) => d.code === "M7210");

    assert.ok(algLoopDiag, "Should detect M7202 algebraic loop");
    assert.strictEqual(algLoopDiag.blockName, "DirectFeedthrough_Gain");
    assert.strictEqual(typeof algLoopDiag.line, "number");
    assert.ok(algLoopDiag.line >= 2);

    assert.ok(unconnPortDiag, "Should detect M7201 unconnected port");
    assert.strictEqual(unconnPortDiag.blockName, "Unconnected_Port");
    assert.ok(unconnPortDiag.line >= 4);

    assert.ok(missingIcDiag, "Should detect M7210 missing initial condition");
    assert.strictEqual(missingIcDiag.blockName, "Integrator_Without_IC");
    assert.ok(missingIcDiag.line >= 3);
  });

  await t.test("Watchdog timeout, terminateSandboxWorker rejection, and fatal error worker reset", async () => {
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    class MockWorker {
      static instances: MockWorker[] = [];
      listeners = new Map<string, Set<(ev: any) => void>>();
      terminated = false;
      posted: WorkerTaskRequest[] = [];
      onPostMessage?: (req: WorkerTaskRequest, w: MockWorker) => void;

      constructor(_url: string) {
        MockWorker.instances.push(this);
      }

      addEventListener(type: string, fn: (ev: any) => void) {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(fn);
      }

      removeEventListener(type: string, fn: (ev: any) => void) {
        this.listeners.get(type)?.delete(fn);
      }

      emit(type: string, ev: any) {
        for (const fn of Array.from(this.listeners.get(type) ?? [])) {
          fn(ev);
        }
      }

      postMessage(req: WorkerTaskRequest) {
        this.posted.push(req);
        this.onPostMessage?.(req, this);
      }

      terminate() {
        this.terminated = true;
      }
    }

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {},
    });
    Object.defineProperty(globalThis, "Worker", {
      configurable: true,
      writable: true,
      value: MockWorker,
    });
    URL.createObjectURL = () => "blob:mock-worker";
    URL.revokeObjectURL = () => {};

    try {
      // 1. Timeout rejects and terminates hung worker
      await assert.rejects(
        () =>
          runSandboxTask({ id: "hung_1", action: "lint", dialect: "simulink", content: "" }, undefined, {
            timeoutMs: 25,
          }),
        /timed out/i,
      );
      assert.strictEqual(MockWorker.instances.length, 1);
      assert.strictEqual(MockWorker.instances[0]!.terminated, true);

      // 2. terminateSandboxWorker() rejects all pending tasks
      const pending1 = runSandboxTask(
        { id: "pending_1", action: "lint", dialect: "simulink", content: "" },
        undefined,
        { timeoutMs: 5000 },
      );
      const pending2 = runSandboxTask(
        { id: "pending_2", action: "lint", dialect: "simulink", content: "" },
        undefined,
        { timeoutMs: 5000 },
      );
      assert.strictEqual(MockWorker.instances.length, 2);
      terminateSandboxWorker();
      await assert.rejects(pending1, /terminated/i);
      await assert.rejects(pending2, /terminated/i);
      assert.strictEqual(MockWorker.instances[1]!.terminated, true);

      // 3. Fatal error rejects pending task and resets activeWorker so next task creates a fresh worker
      const crashingPromise = runSandboxTask(
        { id: "crash_1", action: "lint", dialect: "simulink", content: "" },
        undefined,
        { timeoutMs: 5000 },
      );
      const crashedWorker = MockWorker.instances[2]!;
      crashedWorker.emit("error", { message: "WASM OOM" });
      await assert.rejects(crashingPromise, /Worker fatal crash: WASM OOM/);
      assert.strictEqual(crashedWorker.terminated, true);

      const recoveryPromise = runSandboxTask(
        { id: "recover_1", action: "lint", dialect: "simulink", content: "" },
        undefined,
        { timeoutMs: 5000 },
      );
      assert.strictEqual(MockWorker.instances.length, 4, "Must spawn a fresh Worker after fatal error");
      const freshWorker = MockWorker.instances[3]!;
      freshWorker.emit("message", {
        data: { id: "recover_1", type: "SUCCESS", result: { ok: true }, durationMs: 1 },
      });
      const recovered = await recoveryPromise;
      assert.deepStrictEqual(recovered.result, { ok: true });
    } finally {
      terminateSandboxWorker();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      if (prevWindow) {
        Object.defineProperty(globalThis, "window", prevWindow);
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
      if (prevWorker) {
        Object.defineProperty(globalThis, "Worker", prevWorker);
      } else {
        delete (globalThis as { Worker?: unknown }).Worker;
      }
    }
  });
});
