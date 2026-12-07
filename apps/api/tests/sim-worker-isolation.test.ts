// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EmtNetlistInput } from "@modelscript/pscad";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env["NODE_ENV"] = "test";

import {
  DEFAULT_SIM_WORKER_MEMORY_MB,
  SimWorkerPool,
  runEmtSolveInWorker,
  runPrepareNativeSimulationInWorker,
  shutdownSharedSimWorkerPool,
} from "../src/services/simulation/sim-worker-pool.js";

test("Simulation Worker Pool Isolation & Preemption", async (t) => {
  t.after(async () => {
    await shutdownSharedSimWorkerPool();
  });

  await t.test("keeps main event loop responsive while worker executes heavy CPU spin", async () => {
    const pool = new SimWorkerPool({
      workers: 1,
      defaultTimeoutMs: 5_000,
      maxOldGenerationSizeMb: DEFAULT_SIM_WORKER_MEMORY_MB,
    });
    t.after(async () => {
      await pool.shutdown();
    });

    // Warm up the worker thread so tsx/module loading is not counted in spin overlap
    const warm = await pool.exec<string>({ kind: "echo", payload: "ready" });
    assert.equal(warm.status, "ok");
    assert.equal(warm.result, "ready");

    let timerTicks = 0;
    const heartbeat = setInterval(() => {
      timerTicks++;
    }, 10);

    try {
      const spinResult = await pool.exec<string>({
        kind: "spin",
        durationMs: 220,
        payload: "done",
      });
      assert.equal(spinResult.status, "ok");
      assert.equal(spinResult.result, "done");
      assert.ok(
        timerTicks >= 5,
        `Expected main event loop timer to keep firing during synchronous worker spin (got ${timerTicks} ticks)`,
      );
    } finally {
      clearInterval(heartbeat);
    }
  });

  await t.test("enforces hard worker.terminate() deadline on infinite loop and respawns cleanly", async () => {
    const pool = new SimWorkerPool({
      workers: 1,
      defaultTimeoutMs: 120,
      maxOldGenerationSizeMb: DEFAULT_SIM_WORKER_MEMORY_MB,
    });
    t.after(async () => {
      await pool.shutdown();
    });

    const timedOut = await pool.exec({
      kind: "spin",
      durationMs: -1, // Infinite CPU loop
    });

    assert.equal(timedOut.status, "timed-out");
    assert.equal(timedOut.terminated, true);
    assert.ok(timedOut.error?.includes("exceeded hard timeout"));

    const statsAfterTimeout = pool.getStats();
    assert.equal(statsAfterTimeout.timeouts, 1);
    assert.ok(statsAfterTimeout.terminations >= 1);
    assert.equal(statsAfterTimeout.activeTasks, 0);

    // Subsequent task must succeed on a freshly respawned worker
    const recovered = await pool.exec<number>({ kind: "echo", payload: 42 }, 5_000);
    assert.equal(recovered.status, "ok");
    assert.equal(recovered.result, 42);
    assert.ok(recovered.workerId > timedOut.workerId);
    assert.ok(pool.getStats().respawns >= 1);
  });

  await t.test("executes EmtSolver.solve() cleanly via runEmtSolveInWorker", async () => {
    const netlist: EmtNetlistInput = {
      name: "SimpleAcGrid",
      nominalFrequencyHz: 60.0,
      buses: new Map([
        ["Bus1", { id: "Bus1", baseKv: 230.0, nominalKv: 230.0, connectedBranchIds: ["Line1"] }],
        ["Bus2", { id: "Bus2", baseKv: 230.0, nominalKv: 230.0, connectedBranchIds: ["Line1"] }],
      ]),
      sources: [
        {
          id: "Src1",
          bus: "Bus1",
          voltageKv: 230.0,
          frequencyHz: 60.0,
          phaseDeg: 0.0,
          rSourceOhm: 0.5,
          lSourceHenry: 0.005,
        },
      ],
      branches: [
        {
          id: "Line1",
          fromBus: "Bus1",
          toBus: "Bus2",
          rOhm: 1.2,
          lHenry: 0.02,
          cFarad: 1e-6,
        },
      ],
    };

    const res = await runEmtSolveInWorker(netlist, {
      timeStepSec: 50e-6,
      durationSec: 0.01,
      enableCda: true,
    });

    assert.equal(res.status, "ok", `Expected ok status, got ${res.status}: ${res.error ?? ""}`);
    assert.ok(res.result);
    assert.equal(res.result.metrics.totalSteps, 200);
    const vBus2 = res.result.busVoltages.get("Bus2");
    assert.ok(vBus2 instanceof Float64Array);
    assert.equal(vBus2.length, 200);
  });

  await t.test(
    "executes prepareNativeSimulation inside isolated worker via runPrepareNativeSimulationInWorker",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sim-worker-native-"));
      try {
        const moFile = path.join(tmpDir, "Decay.mo");
        fs.writeFileSync(
          moFile,
          `model Decay
  Real x(start=1.0);
equation
  der(x) = -x;
end Decay;`,
          "utf8",
        );

        const res = await runPrepareNativeSimulationInWorker(tmpDir, {
          modelName: "Decay",
          sourceFiles: [moFile],
          startTime: 0,
          stopTime: 1,
          numberOfIntervals: 20,
          solver: "rk4",
        });

        assert.equal(res.status, "ok", `Expected ok status, got ${res.status}: ${res.error ?? ""}`);
        assert.ok(res.result);
        assert.ok(fs.existsSync(res.result.cFile), "Worker should write generated C simulation file");
        assert.ok(fs.existsSync(res.result.runScript), "Worker should write generated run script");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
