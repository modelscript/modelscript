// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EmtNetlistInput } from "@modelscript/pscad";
import express from "express";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { pscadRouter } from "../src/routes/pscad.js";
import {
  DEFAULT_SIM_WORKER_MEMORY_MB,
  SimWorkerPool,
  runEmtSolveInWorker,
  runPrepareNativeSimulationInWorker,
  shutdownSharedSimWorkerPool,
} from "../src/services/simulation/sim-worker-pool.js";

const SAMPLE_PSCX_XML = `<?xml version="1.0" encoding="UTF-8"?>
<project name="WorkerIsolatedGrid" version="5.0.0" type="normal">
  <param name="time_step" value="50.0"/>
  <param name="time_duration" value="0.01"/>
  <param name="start_type" value="0"/>
  <param name="f_base" value="60.0"/>
  <hierarchy>
    <call name="Main" link="10001" />
  </hierarchy>
  <definitions>
    <definition name="Main" type="module">
      <schematic>
        <User classid="UserCmp" defn="source_3p" id="1" x="100" y="200" orient="0">
          <param name="Name" value="Gen1"/>
          <param name="V" value="230.0"/>
          <param name="MVA" value="250.0"/>
          <port name="out" pos="[20, 0]"/>
        </User>
        <Bus name="Bus1" id="B1" x="120" y="200" length="60" vbase="230.0"/>
        <User classid="UserCmp" defn="tline_3p" id="2" x="250" y="200" orient="0">
          <param name="Name" value="Line1"/>
          <param name="Length" value="25.0"/>
          <param name="R" value="0.035"/>
          <param name="L" value="0.0012"/>
          <param name="C" value="1.2e-8"/>
          <port name="in" pos="[-40, 0]"/>
          <port name="out" pos="[40, 0]"/>
        </User>
        <Bus name="Bus2" id="B2" x="350" y="200" length="60" vbase="230.0"/>
      </schematic>
    </definition>
  </definitions>
</project>`;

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

  await t.test("routes /api/v1/pscad/simulate through isolated worker pool", async () => {
    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use("/api/v1/pscad", pscadRouter());

    const simRes = await request(app).post("/api/v1/pscad/simulate").send({
      documentText: SAMPLE_PSCX_XML,
      durationSec: 0.005,
      timeStepSec: 50e-6,
    });

    assert.equal(simRes.status, 200, `Unexpected status ${simRes.status}: ${JSON.stringify(simRes.body)}`);
    assert.equal(simRes.body.project?.name, "WorkerIsolatedGrid");
    assert.equal(simRes.body.simulationReport?.solver, "EmtSolver");
    assert.equal(simRes.body.simulationReport?.status, "completed");
    assert.equal(simRes.body.simulationReport?.steps, 100);
    assert.ok(Array.isArray(simRes.body.simulationResult?.time));
    assert.equal(simRes.body.simulationResult.time.length, 100);

    // Bounds validation still returns 400 cleanly
    const badRes = await request(app).post("/api/v1/pscad/simulate").send({
      documentText: SAMPLE_PSCX_XML,
      durationSec: 99,
    });
    assert.equal(badRes.status, 400);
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
