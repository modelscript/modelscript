// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { getComputeProfile } from "../src/services/hpc/compute-profiles.js";
import { buildK8sIndexedJobManifest, K8sIndexedJobDriver } from "../src/services/hpc/drivers/k8s-indexed-job-driver.js";
import { HpcEngine } from "../src/services/hpc/hpc-engine.js";
import type { HpcJobSpec } from "../src/services/hpc/hpc-types.js";

function createBaseSpec(overrides: Partial<HpcJobSpec> = {}): HpcJobSpec {
  return {
    jobId: "sweep_job_42",
    name: "ParameterSweep",
    command: "/opt/modelscript/bin/msx-worker",
    args: ["--sweep", "thermal.mo"],
    workingDir: "/tmp/msx-work",
    profileId: "standard",
    resources: {
      cpusPerTask: 4,
      memoryMb: 4096,
      ...overrides.resources,
    },
    ...overrides,
  };
}

test("Kubernetes Indexed Job HPC Driver", async (t) => {
  await t.test("buildK8sIndexedJobManifest parses arrayRange, clamps parallelism, and enforces hardening", () => {
    const spec = createBaseSpec({
      resources: {
        cpusPerTask: 4,
        memoryMb: 8192,
        arrayRange: "0-39",
        arrayThrottle: 12,
        maxWallClockSeconds: 1800,
      },
      env: {
        SOLVER_MODE: "implicit",
        LD_PRELOAD: "/tmp/evil.so",
        PATH: "/evil/bin",
        BASH_ENV: "/tmp/evil.sh",
        JWT_SECRET: "leak-me",
        AIRGAP_ENFORCED: "false",
        MSX_JOB_ID: "spoofed",
      },
    });

    const manifest = buildK8sIndexedJobManifest(spec, {
      namespace: "modelscript-system",
      workerImage: "ghcr.io/modelscript/hpc-worker:0.1.0",
      offlineBundlePvc: "modelscript-offline-bundle-pvc",
      serviceAccountName: "modelscript-hpc-worker",
    });

    assert.equal(manifest.apiVersion, "batch/v1");
    assert.equal(manifest.kind, "Job");
    assert.equal(manifest.metadata.namespace, "modelscript-system");
    assert.equal(manifest.spec.completionMode, "Indexed");
    assert.equal(manifest.spec.completions, 40);
    assert.equal(manifest.spec.parallelism, 12);
    assert.equal(manifest.spec.backoffLimit, 1);
    assert.equal(manifest.spec.activeDeadlineSeconds, 1800);

    // Hardened pod security context
    const podSpec = manifest.spec.template.spec;
    assert.equal(podSpec.automountServiceAccountToken, false);
    assert.equal(podSpec.serviceAccountName, "modelscript-hpc-worker");
    assert.deepEqual(podSpec.securityContext, {
      runAsNonRoot: true,
      runAsUser: 10001,
      runAsGroup: 10001,
      fsGroup: 10001,
      seccompProfile: { type: "RuntimeDefault" },
    });

    // Hardened container security context
    const container = podSpec.containers[0];
    assert.ok(container);
    assert.equal(container.image, "ghcr.io/modelscript/hpc-worker:0.1.0");
    assert.deepEqual(container.securityContext, {
      runAsNonRoot: true,
      runAsUser: 10001,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });

    // Volume mounts and volumes
    assert.deepEqual(container.volumeMounts, [
      {
        name: "offline-bundle",
        mountPath: "/var/lib/modelscript/offline-bundle",
        readOnly: true,
      },
      {
        name: "tmp",
        mountPath: "/tmp",
      },
    ]);
    assert.deepEqual(podSpec.volumes, [
      {
        name: "offline-bundle",
        persistentVolumeClaim: {
          claimName: "modelscript-offline-bundle-pvc",
          readOnly: true,
        },
      },
      {
        name: "tmp",
        emptyDir: {
          medium: "Memory",
          sizeLimit: "1Gi",
        },
      },
    ]);

    // Sanitized env + enforced airgap/job env
    const envByName = new Map(container.env.map((e) => [e.name, e.value]));
    assert.equal(envByName.get("SOLVER_MODE"), "implicit");
    assert.equal(envByName.get("AIRGAP_ENFORCED"), "true");
    assert.equal(envByName.get("MSX_JOB_ID"), "sweep_job_42");
    assert.equal(envByName.has("LD_PRELOAD"), false);
    assert.equal(envByName.has("PATH"), false);
    assert.equal(envByName.has("BASH_ENV"), false);
    assert.equal(envByName.has("JWT_SECRET"), false);
  });

  await t.test("buildK8sIndexedJobManifest clamps arrayRange, arrayThrottle, and deadline defaults", () => {
    const singleIndex = buildK8sIndexedJobManifest(
      createBaseSpec({
        resources: { arrayRange: "5", arrayThrottle: 99, timeLimitMinutes: 15 },
      }),
    );
    assert.equal(singleIndex.spec.completions, 1);
    assert.equal(singleIndex.spec.parallelism, 1);
    assert.equal(singleIndex.spec.activeDeadlineSeconds, 900);

    const invertedRange = buildK8sIndexedJobManifest(
      createBaseSpec({
        resources: { arrayRange: "10-5", arrayThrottle: -4 },
      }),
    );
    assert.equal(invertedRange.spec.completions, 1);
    assert.equal(invertedRange.spec.parallelism, 1);
    assert.equal(invertedRange.spec.activeDeadlineSeconds, 3600);

    const highThrottle = buildK8sIndexedJobManifest(
      createBaseSpec({
        resources: { arrayRange: "1-10", arrayThrottle: 500 },
      }),
    );
    assert.equal(highThrottle.spec.completions, 10);
    assert.equal(highThrottle.spec.parallelism, 10);
  });

  await t.test("K8sIndexedJobDriver lifecycle with mocked fetchImpl", async () => {
    const requests: Array<{ url: string; method: string; auth?: string | undefined; body?: string | undefined }> = [];
    let currentJobPayload: Record<string, unknown> = {
      metadata: { name: "sweep-job-42", namespace: "hpc-ns" },
      spec: { completions: 4, parallelism: 2 },
      status: { active: 0, succeeded: 0, failed: 0 },
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = init?.headers as Record<string, string> | undefined;
      requests.push({
        url,
        method,
        auth: headers?.["Authorization"],
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (url === "https://k8s.internal:6443/apis/batch/v1/namespaces/hpc-ns/jobs" && method === "POST") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { metadata?: { name?: string } };
        return new Response(
          JSON.stringify({
            metadata: { name: parsed.metadata?.name ?? "sweep-job-42", namespace: "hpc-ns" },
            spec: { completions: 4, parallelism: 2 },
            status: {},
          }),
          { status: 201 },
        );
      }

      if (url === "https://k8s.internal:6443/apis/batch/v1/namespaces/hpc-ns/jobs/sweep-job-42" && method === "GET") {
        return new Response(JSON.stringify(currentJobPayload), { status: 200 });
      }

      if (
        url ===
          "https://k8s.internal:6443/apis/batch/v1/namespaces/hpc-ns/jobs/sweep-job-42?propagationPolicy=Background" &&
        method === "DELETE"
      ) {
        return new Response(JSON.stringify({ status: "Success" }), { status: 200 });
      }

      if (url === "https://k8s.internal:6443/apis/batch/v1/namespaces/hpc-ns/jobs?limit=1" && method === "GET") {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }

      return new Response("Not Found", { status: 404 });
    };

    const driver = new K8sIndexedJobDriver({
      apiServerUrl: "https://k8s.internal:6443",
      namespace: "hpc-ns",
      bearerToken: "k8s-sa-token",
      fetchImpl: mockFetch,
    });
    assert.equal(driver.type, "k8s-indexed-job");

    const health = await driver.healthCheck();
    assert.equal(health.ok, true);

    const spec = createBaseSpec({
      resources: { cpusPerTask: 4, memoryMb: 4096, arrayRange: "0-3", arrayThrottle: 2 },
    });
    const submission = await driver.submit(spec);
    assert.equal(submission.nativeJobId, "sweep-job-42");
    assert.equal(submission.driverType, "k8s-indexed-job");
    assert.equal(requests.find((r) => r.method === "POST")?.auth, "Bearer k8s-sa-token");

    // PENDING
    assert.deepEqual(await driver.pollStatus("sweep-job-42"), { state: "PENDING" });

    // RUNNING
    currentJobPayload = {
      metadata: { name: "sweep-job-42", namespace: "hpc-ns" },
      spec: { completions: 4, parallelism: 2 },
      status: { active: 2, succeeded: 1, failed: 0, startTime: "2026-12-01T10:00:00Z" },
    };
    assert.deepEqual(await driver.pollStatus("sweep-job-42"), { state: "RUNNING" });

    // COMPLETED via Complete condition
    currentJobPayload = {
      metadata: { name: "sweep-job-42", namespace: "hpc-ns" },
      spec: { completions: 4, parallelism: 2 },
      status: {
        active: 0,
        succeeded: 4,
        failed: 0,
        startTime: "2026-12-01T10:00:00Z",
        completionTime: "2026-12-01T10:02:00Z",
        conditions: [{ type: "Complete", status: "True" }],
      },
    };
    assert.deepEqual(await driver.pollStatus("sweep-job-42"), { state: "COMPLETED", exitCode: 0 });

    const profile = getComputeProfile("standard");
    const metrics = await driver.getMetrics("sweep-job-42", spec.workingDir, profile);
    assert.equal(metrics.wallClockSeconds, 120);
    assert.equal(metrics.cpuCoreSeconds, 480);
    assert.equal(metrics.peakMemoryMb, 4096);
    assert.equal(metrics.exitCode, 0);
    assert.ok(metrics.costCredits > 0);

    // FAILED via Failed condition
    currentJobPayload = {
      metadata: { name: "sweep-job-42", namespace: "hpc-ns" },
      spec: { completions: 4, parallelism: 2 },
      status: {
        active: 0,
        succeeded: 1,
        failed: 2,
        conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded" }],
      },
    };
    assert.deepEqual(await driver.pollStatus("sweep-job-42"), { state: "FAILED", exitCode: 1 });

    // Log path check
    assert.equal(driver.getLogPath("sweep-job-42", "/tmp/work"), path.join("/tmp/work", "k8s-sweep-job-42.log"));

    // CANCEL
    const cancelled = await driver.cancel("sweep-job-42");
    assert.equal(cancelled, true);
    assert.ok(
      requests.some(
        (r) =>
          r.method === "DELETE" &&
          r.url.endsWith("/apis/batch/v1/namespaces/hpc-ns/jobs/sweep-job-42?propagationPolicy=Background"),
      ),
    );
    assert.deepEqual(await driver.pollStatus("sweep-job-42"), { state: "CANCELLED", exitCode: 130 });
  });

  await t.test("K8sIndexedJobDriver healthCheck reports failure when API is unreachable", async () => {
    const failingDriver = new K8sIndexedJobDriver({
      apiServerUrl: "https://k8s.internal:6443",
      fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
    });
    const health = await failingDriver.healthCheck();
    assert.equal(health.ok, false);
    assert.ok(health.details?.includes("401"));
  });

  await t.test("HpcEngine instantiates K8sIndexedJobDriver for k8s-indexed-job backend", () => {
    const prevBackend = process.env["HPC_BACKEND"];
    delete process.env["HPC_BACKEND"];
    try {
      const engine = new HpcEngine({ defaultBackend: "k8s-indexed-job" });
      const driver = engine.getDriver();
      assert.equal(driver.type, "k8s-indexed-job");
      assert.ok(driver instanceof K8sIndexedJobDriver);
    } finally {
      if (prevBackend !== undefined) {
        process.env["HPC_BACKEND"] = prevBackend;
      }
    }
  });
});
