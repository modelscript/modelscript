// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env["NODE_ENV"] = "test";

import { getComputeProfile } from "../src/services/hpc/compute-profiles.js";
import { SidecarDriver } from "../src/services/hpc/drivers/sidecar-driver.js";
import { HpcEngine } from "../src/services/hpc/hpc-engine.js";
import type { HpcJobSpec } from "../src/services/hpc/hpc-types.js";
import { createSidecarServer } from "../src/services/hpc/sidecar-server.js";

const TEST_TOKEN = "a9f3e7b1c5d80246a9f3e7b1c5d80246a9f3e7b1";

async function startServer(
  options: Parameters<typeof createSidecarServer>[0],
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createSidecarServer(options);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function waitForTerminalState(
  driver: SidecarDriver,
  jobId: string,
  timeoutMs = 5000,
): Promise<{ state: string; exitCode?: number | undefined }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await driver.pollStatus(jobId);
    if (status.state === "COMPLETED" || status.state === "FAILED" || status.state === "CANCELLED") {
      return status;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for job '${jobId}' to reach terminal state`);
}

test("Simulation Sandbox Sidecar Server & SidecarDriver", async (t) => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "hpc-sidecar-test-"));
  const scratchRoot = path.join(tmpBase, "scratch");
  const outsideDir = path.join(tmpBase, "outside");
  fs.mkdirSync(scratchRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const { baseUrl, close } = await startServer({
    token: TEST_TOKEN,
    scratchRoot,
    maxConcurrentJobs: 2,
    defaultMaxWallClockSeconds: 30,
    allowedCommands: [process.execPath],
  });

  t.after(async () => {
    await close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  await t.test("unauthenticated GET /health succeeds and reports activeJobs without leaking scratchRoot", async () => {
    const driver = new SidecarDriver({ baseUrl, token: TEST_TOKEN });
    const health = await driver.healthCheck();
    assert.strictEqual(health.ok, true);
    assert.ok(health.details?.includes("0 active"), `Unexpected health details: ${health.details}`);

    const rawRes = await fetch(`${baseUrl}/health`);
    assert.strictEqual(rawRes.status, 200);
    const body = (await rawRes.json()) as { status: string; activeJobs: number; scratchRoot?: string };
    assert.strictEqual(body.status, "ok");
    assert.strictEqual(body.activeJobs, 0);
    assert.strictEqual(body.scratchRoot, undefined);
  });

  await t.test("missing or wrong Bearer token returns 401 on authenticated endpoints", async () => {
    const missingAuth = await fetch(`${baseUrl}/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jobId: "unauth-1",
        command: process.execPath,
        args: ["-e", "console.log('hi')"],
        workingDir: path.join(scratchRoot, "unauth-1"),
      }),
    });
    assert.strictEqual(missingAuth.status, 401);

    const wrongAuth = await fetch(`${baseUrl}/jobs/nonexistent`, {
      method: "GET",
      headers: { Authorization: "Bearer wrong-token-value-1234567890" },
    });
    assert.strictEqual(wrongAuth.status, 401);

    const wrongDelete = await fetch(`${baseUrl}/jobs/nonexistent`, {
      method: "DELETE",
      headers: { Authorization: "Bearer wrong-token-value-1234567890" },
    });
    assert.strictEqual(wrongDelete.status, 401);
  });

  await t.test("unset SIM_SIDECAR_TOKEN fails closed with 503", async () => {
    const origToken = process.env["SIM_SIDECAR_TOKEN"];
    delete process.env["SIM_SIDECAR_TOKEN"];
    const unconfigured = await startServer({ token: "", scratchRoot });
    try {
      const res = await fetch(`${unconfigured.baseUrl}/jobs/some-job`, {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      });
      assert.strictEqual(res.status, 503);
    } finally {
      await unconfigured.close();
      if (origToken !== undefined) {
        process.env["SIM_SIDECAR_TOKEN"] = origToken;
      }
    }
  });

  await t.test("workingDir outside scratchRoot or symlink escape returns 400", async () => {
    const resOutside = await fetch(`${baseUrl}/jobs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_TOKEN}`,
      },
      body: JSON.stringify({
        jobId: "escape-1",
        command: process.execPath,
        args: ["-e", "console.log('nope')"],
        workingDir: outsideDir,
      }),
    });
    assert.strictEqual(resOutside.status, 400);

    const resTraversal = await fetch(`${baseUrl}/jobs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_TOKEN}`,
      },
      body: JSON.stringify({
        jobId: "escape-2",
        command: process.execPath,
        args: ["-e", "console.log('nope')"],
        workingDir: path.join(scratchRoot, "..", "outside"),
      }),
    });
    assert.strictEqual(resTraversal.status, 400);

    const symlinkPath = path.join(scratchRoot, "symlink-outside");
    fs.symlinkSync(outsideDir, symlinkPath);
    const resSymlink = await fetch(`${baseUrl}/jobs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_TOKEN}`,
      },
      body: JSON.stringify({
        jobId: "escape-3",
        command: process.execPath,
        args: ["-e", "console.log('nope')"],
        workingDir: path.join(symlinkPath, "nested"),
      }),
    });
    assert.strictEqual(resSymlink.status, 400);
  });

  await t.test(
    "SidecarDriver.submit, pollStatus, getMetrics, healthCheck, and output.log capture work cleanly without leaking env secrets",
    async () => {
      const driver = new SidecarDriver({ baseUrl, token: TEST_TOKEN });
      const workDir = path.join(scratchRoot, "job-success-1");
      const profile = getComputeProfile("standard");

      process.env["TEST_PARENT_JWT_SECRET"] = "super-secret-value-do-not-leak";
      try {
        const spec: HpcJobSpec = {
          jobId: "job-success-1",
          name: "sidecar-echo",
          command: process.execPath,
          args: [
            "-e",
            "console.log('STDOUT_OK:' + (process.env.OMP_NUM_THREADS || '') + ':' + (process.env.TEST_PARENT_JWT_SECRET || 'CLEAN') + ':' + (process.env.LD_PRELOAD || 'CLEAN')); console.error('STDERR_OK');",
          ],
          workingDir: workDir,
          profileId: profile.id,
          resources: {
            cpusPerTask: 2,
            memoryMb: 512,
            maxWallClockSeconds: 15,
          },
          env: {
            OMP_NUM_THREADS: "2",
            LD_PRELOAD: "/tmp/evil.so",
            MY_SECRET: "should-be-stripped",
          },
        };

        const submission = await driver.submit(spec);
        assert.strictEqual(submission.nativeJobId, "job-success-1");
        assert.strictEqual(submission.driverType, "sidecar");

        const terminal = await waitForTerminalState(driver, "job-success-1");
        assert.strictEqual(terminal.state, "COMPLETED");
        assert.strictEqual(terminal.exitCode, 0);

        const logPath = driver.getLogPath("job-success-1", workDir);
        assert.strictEqual(logPath, path.join(path.resolve(workDir), "output.log"));
        const logContent = fs.readFileSync(logPath, "utf8");
        assert.ok(logContent.includes("STDOUT_OK:2:CLEAN:CLEAN"), `Unexpected log content: ${logContent}`);
        assert.ok(logContent.includes("STDERR_OK"), `Missing stderr in log content: ${logContent}`);

        const metrics = await driver.getMetrics("job-success-1", workDir, profile);
        assert.strictEqual(metrics.nativeJobId, "job-success-1");
        assert.strictEqual(metrics.exitCode, 0);
        assert.ok(metrics.wallClockSeconds >= 0);
        assert.strictEqual(metrics.peakMemoryMb, profile.memoryMb);

        const health = await driver.healthCheck();
        assert.strictEqual(health.ok, true);
      } finally {
        delete process.env["TEST_PARENT_JWT_SECRET"];
      }
    },
  );

  await t.test("SidecarDriver.cancel terminates a long-running sleep process cleanly", async () => {
    const driver = new SidecarDriver({ baseUrl, token: TEST_TOKEN });
    const workDir = path.join(scratchRoot, "job-cancel-1");

    const spec: HpcJobSpec = {
      jobId: "job-cancel-1",
      name: "sidecar-sleep",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      workingDir: workDir,
      resources: { maxWallClockSeconds: 30 },
    };

    await driver.submit(spec);
    const runningStatus = await driver.pollStatus("job-cancel-1");
    assert.strictEqual(runningStatus.state, "RUNNING");

    const cancelled = await driver.cancel("job-cancel-1");
    assert.strictEqual(cancelled, true);

    const terminal = await waitForTerminalState(driver, "job-cancel-1");
    assert.strictEqual(terminal.state, "CANCELLED");

    const secondCancel = await driver.cancel("job-cancel-1");
    assert.strictEqual(secondCancel, false);
  });

  await t.test("enforces maxConcurrentJobs (429) and hard wall-clock timeout", async () => {
    const driver = new SidecarDriver({ baseUrl, token: TEST_TOKEN });

    const jobA: HpcJobSpec = {
      jobId: "job-conc-1",
      name: "conc-1",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      workingDir: path.join(scratchRoot, "job-conc-1"),
      resources: { maxWallClockSeconds: 30 },
    };
    const jobB: HpcJobSpec = {
      jobId: "job-conc-2",
      name: "conc-2",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      workingDir: path.join(scratchRoot, "job-conc-2"),
      resources: { maxWallClockSeconds: 30 },
    };

    await driver.submit(jobA);
    await driver.submit(jobB);

    const overLimitRes = await fetch(`${baseUrl}/jobs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_TOKEN}`,
      },
      body: JSON.stringify({
        jobId: "job-conc-3",
        command: process.execPath,
        args: ["-e", "console.log('blocked')"],
        workingDir: path.join(scratchRoot, "job-conc-3"),
      }),
    });
    assert.strictEqual(overLimitRes.status, 429);

    await driver.cancel("job-conc-1");
    await driver.cancel("job-conc-2");
    await waitForTerminalState(driver, "job-conc-1");
    await waitForTerminalState(driver, "job-conc-2");

    // Wall-clock timeout test
    await driver.submit({
      jobId: "job-timeout-1",
      name: "timeout-1",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      workingDir: path.join(scratchRoot, "job-timeout-1"),
      resources: { maxWallClockSeconds: 0.15 },
    });

    const timedOut = await waitForTerminalState(driver, "job-timeout-1");
    assert.strictEqual(timedOut.state, "FAILED");
    assert.strictEqual(timedOut.exitCode, 124);
  });

  await t.test("HpcEngine instantiates SidecarDriver when HPC_BACKEND=sidecar or defaultBackend=sidecar", () => {
    const origBackend = process.env["HPC_BACKEND"];
    const origUrl = process.env["SIM_SIDECAR_URL"];
    const origToken = process.env["SIM_SIDECAR_TOKEN"];
    try {
      process.env["SIM_SIDECAR_URL"] = baseUrl;
      process.env["SIM_SIDECAR_TOKEN"] = TEST_TOKEN;
      process.env["HPC_BACKEND"] = "sidecar";

      const envEngine = new HpcEngine();
      assert.strictEqual(envEngine.getDriver().type, "sidecar");

      delete process.env["HPC_BACKEND"];
      const optEngine = new HpcEngine({ defaultBackend: "sidecar" });
      assert.strictEqual(optEngine.getDriver().type, "sidecar");
    } finally {
      if (origBackend !== undefined) process.env["HPC_BACKEND"] = origBackend;
      else delete process.env["HPC_BACKEND"];
      if (origUrl !== undefined) process.env["SIM_SIDECAR_URL"] = origUrl;
      else delete process.env["SIM_SIDECAR_URL"];
      if (origToken !== undefined) process.env["SIM_SIDECAR_TOKEN"] = origToken;
      else delete process.env["SIM_SIDECAR_TOKEN"];
    }
  });
});
