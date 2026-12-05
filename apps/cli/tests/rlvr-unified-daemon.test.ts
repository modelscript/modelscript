// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  probeIsolationCapabilities,
  RlvrIsolationUnavailableError,
  type RlvrIsolationCapabilities,
} from "@modelscript/rlvr-core";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import yargs from "yargs";
import { formatThroughputBenchReport, runRlvrThroughputBench } from "../src/commands/rlvr-bench.js";
import { startRlvrHttpServer } from "../src/commands/rlvr-serve.js";
import { RlvrCommand } from "../src/commands/rlvr.js";

describe("Unified RLVR Daemon Isolation, Bench, and CLI Wiring", () => {
  it("GET /health reports isolation trust, tier, failClosed, and capabilities", async () => {
    const started = await startRlvrHttpServer({
      host: "127.0.0.1",
      port: 0,
      workers: 1,
    });
    try {
      const res = await fetch(`${started.url}/health`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        status: string;
        isolation: {
          trust: string;
          tier: string;
          failClosed: boolean;
          capabilities: RlvrIsolationCapabilities;
        };
      };
      assert.equal(body.status, "ok");
      assert.equal(body.isolation.trust, "trusted_local");
      assert.equal(body.isolation.tier, "worker_thread");
      assert.equal(body.isolation.failClosed, true);
      assert.equal(body.isolation.capabilities.workerThread, true);
      assert.equal(typeof body.isolation.capabilities.wasmtimeCli, "boolean");
      assert.equal(typeof body.isolation.capabilities.gvisorAvailable, "boolean");
    } finally {
      await started.shutdown();
    }
  });

  it("startRlvrHttpServer enforces fail-closed startup for untrusted_native when no container runtime is present", async () => {
    const caps = await probeIsolationCapabilities();
    const hasContainer =
      caps.gvisorAvailable ||
      caps.containerRuntime === "runsc" ||
      caps.containerRuntime === "podman" ||
      caps.containerRuntime === "docker";

    if (!hasContainer) {
      await assert.rejects(
        () =>
          startRlvrHttpServer({
            host: "127.0.0.1",
            port: 0,
            workers: 1,
            isolationTrust: "untrusted_native",
            failClosed: true,
          }),
        (err: unknown) => {
          assert.ok(err instanceof RlvrIsolationUnavailableError);
          assert.equal(err.trust, "untrusted_native");
          assert.equal(err.tier, "container_gvisor");
          return true;
        },
      );
    } else {
      const started = await startRlvrHttpServer({
        host: "127.0.0.1",
        port: 0,
        workers: 1,
        isolationTrust: "untrusted_native",
        failClosed: true,
      });
      try {
        assert.equal(started.isolation.trust, "untrusted_native");
        assert.equal(started.isolation.tier, "container_gvisor");
        assert.equal(started.isolation.failClosed, true);
      } finally {
        await started.shutdown();
      }
    }
  });

  it("runRlvrThroughputBench completes 12 rollouts with valid latency percentiles and positive throughput", async () => {
    const report = await runRlvrThroughputBench({
      totalRollouts: 12,
      concurrency: 4,
      workers: 1,
      batchSize: 3,
    });

    assert.equal(report.schemaVersion, "1.0.0");
    assert.equal(report.totalRollouts, 12);
    assert.equal(report.completedRollouts, 12);
    assert.equal(report.requestCount, 4);
    assert.equal(report.passedCount + report.failedCount, 12);
    assert.ok(report.passedCount > 0, `Expected positive passedCount, got ${report.passedCount}`);
    assert.ok(report.rolloutsPerSec > 0, `Expected positive rolloutsPerSec, got ${report.rolloutsPerSec}`);
    assert.ok(report.p50Ms > 0);
    assert.ok(report.p50Ms <= report.p95Ms, `Expected p50Ms (${report.p50Ms}) <= p95Ms (${report.p95Ms})`);
    assert.ok(report.p95Ms <= report.p99Ms, `Expected p95Ms (${report.p95Ms}) <= p99Ms (${report.p99Ms})`);
    assert.equal(report.poolStats.totalCompleted, 12);

    const formatted = formatThroughputBenchReport(report);
    assert.match(formatted, /RLVR Throughput Benchmark/);
    assert.match(formatted, /12\/12/);
  });

  it("RlvrCommand.builder parses --unified serve flags and bench action options cleanly", async () => {
    const parser = yargs()
      .command({
        ...RlvrCommand,
        handler: () => {},
      })
      .exitProcess(false)
      .fail((msg, err) => {
        throw err ?? new Error(msg);
      });

    const unifiedServe = await parser.parseAsync([
      "rlvr",
      "serve",
      "--unified",
      "--port",
      "8777",
      "--workers",
      "2",
      "--isolation-trust",
      "untrusted_wasm",
      "--no-fail-closed",
    ]);
    assert.equal(unifiedServe.action, "serve");
    assert.equal(unifiedServe.unified, true);
    assert.equal(unifiedServe.port, 8777);
    assert.equal(unifiedServe.workers, 2);
    assert.equal(unifiedServe.isolationTrust, "untrusted_wasm");
    assert.equal(unifiedServe.failClosed, false);

    const legacyServe = await parser.parseAsync(["rlvr", "serve"]);
    assert.equal(legacyServe.action, "serve");
    assert.equal(legacyServe.unified, false);

    const benchParsed = await parser.parseAsync([
      "rlvr",
      "bench",
      "--env-id",
      "modelscript/cad-bracket-clearance@1.0.0",
      "--rollouts",
      "24",
      "--concurrency",
      "6",
      "--workers",
      "2",
      "--batch-size",
      "4",
      "--json",
    ]);
    assert.equal(benchParsed.action, "bench");
    assert.equal(benchParsed.envId, "modelscript/cad-bracket-clearance@1.0.0");
    assert.equal(benchParsed.rollouts, 24);
    assert.equal(benchParsed.concurrency, 6);
    assert.equal(benchParsed.workers, 2);
    assert.equal(benchParsed.batchSize, 4);
    assert.equal(benchParsed.json, true);
  });
});
