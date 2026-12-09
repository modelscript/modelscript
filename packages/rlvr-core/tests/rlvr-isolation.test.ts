// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  ContainerIsolationDriver,
  defaultExecProbe,
  probeIsolationCapabilities,
  RlvrIsolationPathError,
  RlvrIsolationUnavailableError,
  selectIsolationDriver,
  WasiFuelIsolationDriver,
  WorkerThreadIsolationDriver,
  type RlvrIsolationCapabilities,
} from "../src/index.js";

describe("rlvr-isolation", () => {
  describe("selectIsolationDriver", () => {
    it("enforces fail-closed behavior for untrusted_native when no container runtime or gVisor is available", async () => {
      const noContainerCaps: RlvrIsolationCapabilities = {
        workerThread: true,
        wasmtimeCli: true,
        wasmtimeVersion: "wasmtime-cli 24.0.0",
        containerRuntime: null,
        gvisorAvailable: false,
      };

      await assert.rejects(
        () =>
          selectIsolationDriver(
            {
              trust: "untrusted_native",
              preferredTier: "worker_thread",
            },
            noContainerCaps,
          ),
        (err: unknown) => {
          assert.ok(err instanceof RlvrIsolationUnavailableError);
          assert.equal(err.tier, "container_gvisor");
          assert.equal(err.trust, "untrusted_native");
          assert.match(err.message, /refusing worker_thread fallback/i);
          return true;
        },
      );

      // Explicit failClosed: true also rejects
      await assert.rejects(
        () =>
          selectIsolationDriver(
            {
              trust: "untrusted_native",
              failClosed: true,
            },
            noContainerCaps,
          ),
        RlvrIsolationUnavailableError,
      );

      // Only when failClosed === false may it fall back to worker_thread
      const fallbackDriver = await selectIsolationDriver(
        {
          trust: "untrusted_native",
          failClosed: false,
        },
        noContainerCaps,
      );
      assert.equal(fallbackDriver.tier, "worker_thread");
      await fallbackDriver.dispose?.();
    });

    it("selects container_gvisor for untrusted_native when gVisor or rootless Podman is available", async () => {
      const gvisorCaps: RlvrIsolationCapabilities = {
        workerThread: true,
        wasmtimeCli: false,
        containerRuntime: "docker",
        gvisorAvailable: true,
      };
      const gvisorDriver = await selectIsolationDriver(
        { trust: "untrusted_native", memoryLimitMb: 256, timeoutMs: 3000 },
        gvisorCaps,
      );
      assert.equal(gvisorDriver.tier, "container_gvisor");
      const gvisorSpec = gvisorDriver.buildCommandSpec({ command: ["./sim"] });
      assert.equal(gvisorSpec.executable, "docker");
      assert.ok(gvisorSpec.args.includes("--runtime=runsc"));
      assert.ok(gvisorSpec.args.includes("--memory=256m"));

      const podmanCaps: RlvrIsolationCapabilities = {
        workerThread: true,
        wasmtimeCli: false,
        containerRuntime: "podman",
        gvisorAvailable: false,
      };
      const podmanDriver = await selectIsolationDriver({ trust: "untrusted_native" }, podmanCaps);
      assert.equal(podmanDriver.tier, "container_gvisor");
      const podmanSpec = podmanDriver.buildCommandSpec({ command: ["./sim"] });
      assert.equal(podmanSpec.executable, "podman");
      assert.ok(!podmanSpec.args.includes("--runtime=runsc"));
    });

    it("selects wasi_fuel for untrusted_wasm when wasmtimeCli is available and enforces fail-closed fallback rules", async () => {
      const withWasmtime: RlvrIsolationCapabilities = {
        workerThread: true,
        wasmtimeCli: true,
        wasmtimeVersion: "wasmtime-cli 25.0.0",
        containerRuntime: null,
        gvisorAvailable: false,
      };
      const wasiDriver = await selectIsolationDriver(
        { trust: "untrusted_wasm", fuelBudget: 750_000, memoryLimitMb: 64 },
        withWasmtime,
      );
      assert.equal(wasiDriver.tier, "wasi_fuel");

      const withoutWasmtime: RlvrIsolationCapabilities = {
        workerThread: true,
        wasmtimeCli: false,
        containerRuntime: null,
        gvisorAvailable: false,
      };

      // failClosed: true (and default undefined) throws
      await assert.rejects(
        () => selectIsolationDriver({ trust: "untrusted_wasm", failClosed: true }, withoutWasmtime),
        (err: unknown) => {
          assert.ok(err instanceof RlvrIsolationUnavailableError);
          assert.equal(err.tier, "wasi_fuel");
          assert.equal(err.trust, "untrusted_wasm");
          return true;
        },
      );
      await assert.rejects(
        () => selectIsolationDriver({ trust: "untrusted_wasm" }, withoutWasmtime),
        RlvrIsolationUnavailableError,
      );

      // failClosed: false falls back to worker_thread
      const fallbackDriver = await selectIsolationDriver(
        { trust: "untrusted_wasm", failClosed: false },
        withoutWasmtime,
      );
      assert.equal(fallbackDriver.tier, "worker_thread");
      await fallbackDriver.dispose?.();
    });

    it("selects worker_thread for trusted_local", async () => {
      const driver = await selectIsolationDriver(
        { trust: "trusted_local", timeoutMs: 1200, memoryLimitMb: 128 },
        {
          workerThread: true,
          wasmtimeCli: false,
          containerRuntime: null,
          gvisorAvailable: false,
        },
      );
      assert.equal(driver.tier, "worker_thread");
      await driver.dispose?.();
    });
  });

  describe("WasiFuelIsolationDriver", () => {
    it("builds deterministic fuel, memory, zero-network, and capability-scoped /workspace flags", () => {
      const driver = new WasiFuelIsolationDriver({
        fuelBudget: 250_000,
        memoryLimitMb: 64,
        timeoutMs: 1500,
        workspaceRoot: "/sandbox/workspaces",
      });

      const specA = driver.buildCommandSpec({
        workspaceDir: "run-01",
        modulePath: "bin/model.wasm",
        args: ["--step", "0.01"],
        env: { Z_VAR: "2", A_VAR: "1" },
      });
      const specB = driver.buildCommandSpec({
        workspaceDir: "run-01",
        modulePath: "bin/model.wasm",
        args: ["--step", "0.01"],
        env: { A_VAR: "1", Z_VAR: "2" },
      });

      assert.deepEqual(specA, specB);
      assert.equal(specA.tier, "wasi_fuel");
      assert.equal(specA.executable, "wasmtime");
      assert.equal(specA.allowNetwork, false);
      assert.equal(specA.fuelBudget, 250_000);
      assert.equal(specA.memoryLimitMb, 64);
      assert.equal(specA.preopenWorkspaceDir, path.resolve("/sandbox/workspaces/run-01"));

      assert.deepEqual(specA.args, [
        "run",
        "--fuel",
        "250000",
        "--W",
        `max-memory-size=${64 * 1024 * 1024}`,
        "-S",
        "inherit-network=n",
        `--dir=${path.resolve("/sandbox/workspaces/run-01")}::/workspace`,
        "--env",
        "A_VAR=1",
        "--env",
        "LANG=C.UTF-8",
        "--env",
        "LC_ALL=C.UTF-8",
        "--env",
        "Z_VAR=2",
        "--",
        path.resolve("/sandbox/workspaces/run-01/bin/model.wasm"),
        "--step",
        "0.01",
      ]);
    });

    it("enforces strict path containment and blocks traversal, delimiter injection, and symlink escapes", () => {
      const tempRoot = mkdtempSync(path.join(tmpdir(), "rlvr-wasi-contain-"));
      try {
        const wsDir = path.join(tempRoot, "ws");
        const outsideDir = path.join(tempRoot, "outside");
        mkdirSync(wsDir, { recursive: true });
        mkdirSync(outsideDir, { recursive: true });
        const outsideWasm = path.join(outsideDir, "secret.wasm");
        writeFileSync(outsideWasm, "wasm");
        const symlinkWasm = path.join(wsDir, "link.wasm");
        symlinkSync(outsideWasm, symlinkWasm);

        const driver = new WasiFuelIsolationDriver({ workspaceRoot: wsDir });

        // Relative escape from modulePath
        assert.throws(() => driver.buildCommandSpec({ modulePath: "../outside/secret.wasm" }), RlvrIsolationPathError);
        // Absolute path outside workspace
        assert.throws(() => driver.buildCommandSpec({ modulePath: outsideWasm }), RlvrIsolationPathError);
        // Workspace escape
        assert.throws(
          () => driver.buildCommandSpec({ workspaceDir: "../outside", modulePath: "secret.wasm" }),
          RlvrIsolationPathError,
        );
        // Symlink pointing outside workspace
        assert.throws(() => driver.buildCommandSpec({ modulePath: "link.wasm" }), RlvrIsolationPathError);
        // Delimiter injection (`::` in wasmtime --dir)
        assert.throws(
          () =>
            new WasiFuelIsolationDriver().buildCommandSpec({
              workspaceDir: path.join(tempRoot, "bad::dir"),
              modulePath: "mod.wasm",
            }),
          RlvrIsolationPathError,
        );
        // Filenames starting with `..` inside workspace are allowed
        const validSpec = driver.buildCommandSpec({ modulePath: "..valid-prefix.wasm" });
        assert.equal(validSpec.args.at(-1), path.join(wsDir, "..valid-prefix.wasm"));
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it("throws fail-closed RlvrIsolationUnavailableError when wasmtime is unavailable and executeWasmCommand is called", async () => {
      const driver = new WasiFuelIsolationDriver({
        wasmtimeAvailable: false,
        failClosed: true,
      });

      await assert.rejects(
        () =>
          driver.executeWasmCommand({
            workspaceDir: "/sandbox/ws",
            modulePath: "rollout.wasm",
          }),
        (err: unknown) => {
          assert.ok(err instanceof RlvrIsolationUnavailableError);
          assert.equal(err.tier, "wasi_fuel");
          return true;
        },
      );
    });
  });

  describe("ContainerIsolationDriver", () => {
    it("builds rootless hardened container flags with --runtime=runsc, pids, and memory limits", () => {
      const driver = new ContainerIsolationDriver({
        runtime: "docker",
        gvisorAvailable: true,
        memoryLimitMb: 512,
        pidsLimit: 64,
        cpus: 1,
        workspaceRoot: "/var/rlvr",
      });

      const spec = driver.buildCommandSpec({
        image: "ghcr.io/modelscript/c99-sil:v1",
        workspaceDir: "job-42",
        command: ["./sil_runner", "--dt=0.001"],
      });

      assert.equal(spec.tier, "container_gvisor");
      assert.equal(spec.executable, "docker");
      assert.equal(spec.allowNetwork, false);
      assert.equal(spec.memoryLimitMb, 512);

      for (const requiredFlag of [
        "run",
        "--rm",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=64",
        "--memory=512m",
        "--cpus=1",
        "--user=65534:65534",
        "--runtime=runsc",
      ]) {
        assert.ok(spec.args.includes(requiredFlag), `Missing expected flag: ${requiredFlag}`);
      }

      const mountIdx = spec.args.indexOf("--mount");
      assert.notEqual(mountIdx, -1);
      assert.equal(
        spec.args[mountIdx + 1],
        `type=bind,source=${path.resolve("/var/rlvr/job-42")},target=/workspace,readonly`,
      );
      assert.deepEqual(spec.args.slice(-3), ["ghcr.io/modelscript/c99-sil:v1", "./sil_runner", "--dt=0.001"]);

      // Without gVisor, --runtime=runsc is omitted while all hardening flags remain
      const podmanDriver = new ContainerIsolationDriver({
        runtime: "podman",
        gvisorAvailable: false,
        memoryLimitMb: 128,
      });
      const podmanSpec = podmanDriver.buildCommandSpec({ command: ["./run"] });
      assert.equal(podmanSpec.executable, "podman");
      assert.ok(!podmanSpec.args.includes("--runtime=runsc"));
      assert.ok(podmanSpec.args.includes("--network=none"));
      assert.ok(podmanSpec.args.includes("--cap-drop=ALL"));
    });

    it("throws fail-closed RlvrIsolationUnavailableError when container runtime is unavailable", async () => {
      const driver = new ContainerIsolationDriver({
        runtime: null,
        failClosed: true,
      });

      assert.throws(() => driver.buildCommandSpec({ command: ["./run"] }), RlvrIsolationUnavailableError);
      await assert.rejects(() => driver.executeCommand({ command: ["./run"] }), RlvrIsolationUnavailableError);
    });
  });

  describe("WorkerThreadIsolationDriver", () => {
    it("executes live rollouts, hard-preempts infinite loops, and shuts down cleanly on dispose()", async () => {
      const driver = new WorkerThreadIsolationDriver({
        poolOptions: { workers: 1 },
        defaultTimeoutMs: 1000,
        maxMemoryMb: 64,
      });

      try {
        const okRes = await driver.executeInWorker<number>({
          id: "wt-ok",
          kind: "eval-fn",
          payload: 21,
          code: "return payload * 2;",
        });
        assert.equal(okRes.status, "ok");
        assert.equal(okRes.result, 42);

        const wallStart = performance.now();
        const timedOut = await driver.executeInWorker(
          {
            id: "wt-spin",
            kind: "eval-fn",
            code: "while (true) {}",
          },
          120,
        );
        const elapsed = performance.now() - wallStart;
        assert.equal(timedOut.status, "timed-out");
        assert.ok(elapsed < 1000, `Expected hard preemption < 1000ms, got ${elapsed.toFixed(1)}ms`);

        const recovered = await driver.executeInWorker<string>({
          id: "wt-recover",
          kind: "echo",
          payload: "healthy",
        });
        assert.equal(recovered.status, "ok");
        assert.equal(recovered.result, "healthy");
      } finally {
        await driver.dispose();
      }

      const afterDispose = await driver.executeInWorker({
        id: "wt-after-dispose",
        kind: "echo",
        payload: 1,
      });
      assert.equal(afterDispose.status, "error");
    });
  });

  describe("probeIsolationCapabilities", () => {
    it("completes quickly without hanging on host binaries and detects mocked runtimes accurately", async () => {
      const start = performance.now();
      const liveCaps = await probeIsolationCapabilities({ timeoutMs: 500 });
      const elapsed = performance.now() - start;

      assert.equal(liveCaps.workerThread, true);
      assert.equal(typeof liveCaps.wasmtimeCli, "boolean");
      assert.equal(typeof liveCaps.gvisorAvailable, "boolean");
      assert.ok(elapsed < 2500, `probeIsolationCapabilities took too long: ${elapsed.toFixed(1)}ms`);

      const mocked = await probeIsolationCapabilities({
        timeoutMs: 200,
        execProbe: async (file) => {
          if (file === "wasmtime") {
            return { ok: true, stdout: "wasmtime-cli 24.0.1 (abc123)\n", stderr: "" };
          }
          if (file === "docker") {
            return { ok: true, stdout: '{"runc":{},"runsc":{}}', stderr: "" };
          }
          return { ok: false, stdout: "", stderr: "not found" };
        },
      });

      assert.equal(mocked.workerThread, true);
      assert.equal(mocked.wasmtimeCli, true);
      assert.equal(mocked.wasmtimeVersion, "wasmtime-cli 24.0.1 (abc123)");
      assert.equal(mocked.containerRuntime, "docker");
      assert.equal(mocked.gvisorAvailable, true);
    });

    it("resolves promptly when a child spawns a detached grandchild holding inherited stdout/stderr pipes", async () => {
      const script = [
        'const { spawn } = require("node:child_process");',
        'const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2500)"], { detached: true, stdio: ["ignore", 1, 2] });',
        "gc.unref();",
        'process.stdout.write("PID:" + gc.pid + "\\n");',
      ].join(" ");

      const start = performance.now();
      const outcome = await defaultExecProbe(process.execPath, ["-e", script], 5000);
      const elapsed = performance.now() - start;

      const match = outcome.stdout.match(/PID:(\d+)/);
      const grandchildPid = match ? Number.parseInt(match[1]!, 10) : 0;
      try {
        assert.equal(outcome.ok, true);
        assert.ok(grandchildPid > 0, `Expected grandchild PID in stdout, got ${JSON.stringify(outcome.stdout)}`);
        assert.ok(elapsed < 1000, `Expected probe to resolve promptly after child exit, took ${elapsed.toFixed(1)}ms`);
      } finally {
        if (grandchildPid > 0) {
          try {
            process.kill(grandchildPid, "SIGKILL");
          } catch {
            // Already exited
          }
        }
      }
    });
  });
});
