// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  RlvrHubApiError,
  enqueueRlvrEvalJob,
  exportRlvrEnv,
  fetchRlvrBenchmarks,
  fetchRlvrPublicKey,
  getExportFileDetails,
  getRlvrEvalJob,
  verifyRlvrCertificate,
  type RlvrEvalJob,
  type RlvrExportFormat,
} from "../src/api/rlvr-hub.ts";

describe("RLVR Hub API client helpers", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("fetchRlvrPublicKey requests GET /api/v1/rlvr/public-key and normalizes baseUrl", async () => {
    const calls: Array<{ url: string; method: string | undefined }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(
        JSON.stringify({
          keyId: "rlvr_ed25519_0123456789abcdef",
          algorithm: "Ed25519",
          publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAtest\n-----END PUBLIC KEY-----\n",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const defaultRes = await fetchRlvrPublicKey();
    assert.equal(defaultRes.keyId, "rlvr_ed25519_0123456789abcdef");
    assert.equal(defaultRes.algorithm, "Ed25519");
    assert.match(defaultRes.publicKeyPem, /BEGIN PUBLIC KEY/);

    await fetchRlvrPublicKey("https://modelscript.net/");
    assert.deepEqual(calls, [
      { url: "/api/v1/rlvr/public-key", method: "GET" },
      { url: "https://modelscript.net/api/v1/rlvr/public-key", method: "GET" },
    ]);
  });

  it("fetchRlvrPublicKey throws RlvrHubApiError when server returns an error status", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Signing key unavailable" }), {
        status: 503,
        statusText: "Service Unavailable",
      })) as typeof fetch;

    await assert.rejects(
      () => fetchRlvrPublicKey(),
      (err: unknown) =>
        err instanceof RlvrHubApiError && err.status === 503 && err.message === "Signing key unavailable",
    );
  });

  it("verifyRlvrCertificate sends POST /api/v1/rlvr/verify-certificate with certificateId", async () => {
    let capturedUrl = "";
    let capturedMethod: string | undefined;
    let capturedBody: unknown;
    let capturedContentType: string | undefined;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedMethod = init?.method;
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      capturedContentType = new Headers(init?.headers).get("Content-Type") ?? undefined;
      return new Response(
        JSON.stringify({
          valid: true,
          certificateId: "cert_abc123",
          keyId: "rlvr_ed25519_0123456789abcdef",
          algorithm: "Ed25519",
          payload: {
            certificateId: "cert_abc123",
            verdictSha256: "deadbeef",
            manifestSha256: "cafebabe",
            envId: "modelscript/dc-dc-buck-controller",
            modelId: "claude-sonnet-4-6",
            seed: 4821,
            reward: 0.96,
            hardPass: true,
            timestampMs: 1700000000000,
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const result = await verifyRlvrCertificate("cert_abc123", "http://localhost:4000");
    assert.equal(capturedUrl, "http://localhost:4000/api/v1/rlvr/verify-certificate");
    assert.equal(capturedMethod, "POST");
    assert.equal(capturedContentType, "application/json");
    assert.deepEqual(capturedBody, { certificateId: "cert_abc123" });
    assert.equal(result.valid, true);
    assert.equal(result.keyId, "rlvr_ed25519_0123456789abcdef");
    assert.equal(result.payload?.hardPass, true);
  });

  it("verifyRlvrCertificate surfaces 404 reason via RlvrHubApiError", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          valid: false,
          certificateId: "cert_missing",
          reason: "Certificate not found: cert_missing",
        }),
        { status: 404 },
      )) as typeof fetch;

    await assert.rejects(
      () => verifyRlvrCertificate("cert_missing"),
      (err: unknown) =>
        err instanceof RlvrHubApiError && err.status === 404 && err.message === "Certificate not found: cert_missing",
    );
  });

  it("enqueueRlvrEvalJob and getRlvrEvalJob support queued -> running -> completed lifecycle", async () => {
    const requests: Array<{ url: string; method: string | undefined; body?: string }> = [];
    let pollCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method;
      requests.push({
        url,
        method,
        ...(init?.body !== undefined ? { body: String(init.body) } : {}),
      });

      if (url === "/api/v1/rlvr/eval-jobs" && method === "POST") {
        const queuedJob: RlvrEvalJob = {
          jobId: "job_deadbeef00112233",
          envId: "modelscript/dc-dc-buck-controller",
          modelId: "browser-sandbox-agent",
          seed: 4821,
          turns: 1,
          status: "queued",
          createdAtMs: 1000,
          updatedAtMs: 1000,
        };
        return new Response(JSON.stringify(queuedJob), { status: 202 });
      }

      if (url === "/api/v1/rlvr/eval-jobs/job_deadbeef00112233" && method === "GET") {
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(
            JSON.stringify({
              jobId: "job_deadbeef00112233",
              envId: "modelscript/dc-dc-buck-controller",
              modelId: "browser-sandbox-agent",
              seed: 4821,
              turns: 1,
              status: "running",
              createdAtMs: 1000,
              updatedAtMs: 1020,
              startedAtMs: 1020,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            jobId: "job_deadbeef00112233",
            envId: "modelscript/dc-dc-buck-controller",
            modelId: "browser-sandbox-agent",
            seed: 4821,
            turns: 1,
            status: "completed",
            createdAtMs: 1000,
            updatedAtMs: 1200,
            startedAtMs: 1020,
            completedAtMs: 1200,
            result: {
              passed: true,
              hardPass: true,
              reward: 0.942,
              failedGate: null,
              stlMargin: 0.081,
              gates: [
                {
                  gateId: "gate0-ast",
                  gate: 0,
                  kind: "ast-antihack",
                  passed: true,
                  score: 1,
                  weight: 0.1,
                  elapsedMs: 4,
                  diagnostics: [],
                },
              ],
              certificate: {
                certificateId: "cert_job_001",
                verdictSha256: "aaa",
                manifestSha256: "bbb",
                timestampMs: 1200,
                keyId: "rlvr_ed25519_0123456789abcdef",
                algorithm: "Ed25519",
                signatureBase64: "sig==",
              },
            },
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    }) as typeof fetch;

    const queued = await enqueueRlvrEvalJob({
      envId: "modelscript/dc-dc-buck-controller",
      modelId: "browser-sandbox-agent",
      seed: 4821,
      turns: 1,
      submission: "model Controller end Controller;",
    });
    assert.equal(queued.jobId, "job_deadbeef00112233");
    assert.equal(queued.status, "queued");
    assert.equal(requests[0]?.method, "POST");
    assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), {
      envId: "modelscript/dc-dc-buck-controller",
      modelId: "browser-sandbox-agent",
      seed: 4821,
      turns: 1,
      submission: "model Controller end Controller;",
    });

    const running = await getRlvrEvalJob(queued.jobId);
    assert.equal(running.status, "running");

    const completed = await getRlvrEvalJob(queued.jobId);
    assert.equal(completed.status, "completed");
    assert.equal(completed.result?.hardPass, true);
    assert.equal(completed.result?.certificate.certificateId, "cert_job_001");
  });

  it("exportRlvrEnv calls export endpoint for inspect_ai, harbor, and hf_dataset", async () => {
    const requestedUrls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      const parsed = new URL(url, "http://localhost");
      const format = parsed.searchParams.get("format") as RlvrExportFormat;

      if (format === "hf_dataset") {
        return new Response(
          JSON.stringify({
            format: "hf_dataset",
            schemaVersion: "1.0",
            envId: "modelscript/dc-dc-buck-controller",
            rows: [
              {
                env_id: "modelscript/dc-dc-buck-controller",
                version: "1.2.0",
                modality: "control",
                prompt: "Design PI+FF controller",
              },
            ],
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          format,
          schemaVersion: "1.0",
          envId: "modelscript/dc-dc-buck-controller",
          version: "1.2.0",
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const inspectData = await exportRlvrEnv("modelscript", "dc-dc-buck-controller", "inspect_ai");
    const harborData = await exportRlvrEnv("modelscript", "dc-dc-buck-controller", "harbor");
    const hfData = await exportRlvrEnv("@modelscript", "dc-dc-buck-controller", "hf_dataset");

    assert.equal(inspectData.format, "inspect_ai");
    assert.equal(harborData.format, "harbor");
    assert.equal(hfData.format, "hf_dataset");
    assert.equal(hfData.rows?.length, 1);

    assert.deepEqual(requestedUrls, [
      "/api/v1/rlvr/envs/modelscript/dc-dc-buck-controller/export?format=inspect_ai",
      "/api/v1/rlvr/envs/modelscript/dc-dc-buck-controller/export?format=harbor",
      "/api/v1/rlvr/envs/%40modelscript/dc-dc-buck-controller/export?format=hf_dataset",
    ]);
  });

  it("getExportFileDetails formats .json for inspect_ai/harbor and .jsonl for hf_dataset", () => {
    const inspectFile = getExportFileDetails("modelscript", "dc-dc-buck-controller", "inspect_ai", {
      format: "inspect_ai",
      envId: "modelscript/dc-dc-buck-controller",
    });
    assert.equal(inspectFile.filename, "modelscript-dc-dc-buck-controller.inspect-ai.json");
    assert.equal(inspectFile.mimeType, "application/json;charset=utf-8");
    assert.deepEqual(JSON.parse(inspectFile.serialized), {
      format: "inspect_ai",
      envId: "modelscript/dc-dc-buck-controller",
    });

    const harborFile = getExportFileDetails("modelscript", "dc-dc-buck-controller", "harbor", {
      format: "harbor",
      taskId: "modelscript/dc-dc-buck-controller",
    });
    assert.equal(harborFile.filename, "modelscript-dc-dc-buck-controller.harbor.json");
    assert.equal(harborFile.mimeType, "application/json;charset=utf-8");
    assert.deepEqual(JSON.parse(harborFile.serialized), {
      format: "harbor",
      taskId: "modelscript/dc-dc-buck-controller",
    });

    const hfFile = getExportFileDetails("@modelscript", "dc-dc-buck-controller", "hf_dataset", {
      format: "hf_dataset",
      rows: [
        { env_id: "modelscript/dc-dc-buck-controller", split: "test" },
        { env_id: "modelscript/dc-dc-buck-controller", split: "val" },
      ],
    });
    assert.equal(hfFile.filename, "modelscript-dc-dc-buck-controller.hf-dataset.jsonl");
    assert.equal(hfFile.mimeType, "application/x-ndjson;charset=utf-8");
    const lines = hfFile.serialized.trimEnd().split("\n");
    assert.equal(lines.length, 2);
    assert.deepEqual(JSON.parse(lines[0]!), { env_id: "modelscript/dc-dc-buck-controller", split: "test" });
    assert.deepEqual(JSON.parse(lines[1]!), { env_id: "modelscript/dc-dc-buck-controller", split: "val" });
  });

  it("fetchRlvrBenchmarks requests GET /api/v1/rlvr/benchmarks with serialized filters", async () => {
    const calls: Array<{ url: string; method: string | undefined; hasSignal: boolean }> = [];
    const controller = new AbortController();

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method,
        hasSignal: init?.signal === controller.signal,
      });
      return new Response(
        JSON.stringify({
          total: 250,
          limit: 25,
          offset: 50,
          suite: "v1",
          tasks: [
            {
              taskId: "bench-modelica-buck-001",
              envId: "modelscript/dc-dc-buck-controller@1.2.0",
              family: "dc-dc-buck-controller",
              dialect: "modelica",
              seed: 4821,
              split: "sealed_test",
              difficulty: "frontier",
              suite: "v1",
              description: "Synthesize anti-windup PI+FF controller under ±15% (L, C) uncertainty.",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const emptyFilterRes = await fetchRlvrBenchmarks();
    assert.equal(emptyFilterRes.total, 250);
    assert.equal(emptyFilterRes.tasks.length, 1);
    assert.equal(emptyFilterRes.tasks[0]?.taskId, "bench-modelica-buck-001");

    const filteredRes = await fetchRlvrBenchmarks(
      {
        split: "sealed_test",
        difficulty: "frontier",
        dialect: "modelica",
        family: "dc-dc-buck-controller",
        suite: "v1",
        limit: 25,
        offset: 50,
      },
      "https://modelscript.net/",
      controller.signal,
    );
    assert.equal(filteredRes.total, 250);
    assert.equal(calls[0]?.url, "/api/v1/rlvr/benchmarks");
    assert.equal(calls[0]?.method, "GET");
    assert.equal(calls[0]?.hasSignal, false);

    assert.equal(calls[1]?.method, "GET");
    assert.equal(calls[1]?.hasSignal, true);
    const parsedUrl = new URL(calls[1]!.url);
    assert.equal(parsedUrl.origin, "https://modelscript.net");
    assert.equal(parsedUrl.pathname, "/api/v1/rlvr/benchmarks");
    assert.equal(parsedUrl.searchParams.get("split"), "sealed_test");
    assert.equal(parsedUrl.searchParams.get("difficulty"), "frontier");
    assert.equal(parsedUrl.searchParams.get("dialect"), "modelica");
    assert.equal(parsedUrl.searchParams.get("family"), "dc-dc-buck-controller");
    assert.equal(parsedUrl.searchParams.get("suite"), "v1");
    assert.equal(parsedUrl.searchParams.get("limit"), "25");
    assert.equal(parsedUrl.searchParams.get("offset"), "50");
  });

  it("fetchRlvrBenchmarks omits blank string filters while preserving offset=0 and supports suite=all", async () => {
    let capturedUrl = "";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ total: 400, tasks: [] }), { status: 200 });
    }) as typeof fetch;

    const res = await fetchRlvrBenchmarks({
      split: "   ",
      difficulty: undefined,
      dialect: "spice",
      suite: "all",
      limit: 50,
      offset: 0,
    });

    assert.equal(res.total, 400);
    assert.deepEqual(res.tasks, []);
    const parsedUrl = new URL(capturedUrl, "http://localhost");
    assert.equal(parsedUrl.pathname, "/api/v1/rlvr/benchmarks");
    assert.equal(parsedUrl.searchParams.has("split"), false);
    assert.equal(parsedUrl.searchParams.has("difficulty"), false);
    assert.equal(parsedUrl.searchParams.get("dialect"), "spice");
    assert.equal(parsedUrl.searchParams.get("suite"), "all");
    assert.equal(parsedUrl.searchParams.get("limit"), "50");
    assert.equal(parsedUrl.searchParams.get("offset"), "0");
  });

  it("fetchRlvrBenchmarks throws RlvrHubApiError on HTTP error responses", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Benchmark suite index unavailable" }), {
        status: 503,
        statusText: "Service Unavailable",
      })) as typeof fetch;

    await assert.rejects(
      () => fetchRlvrBenchmarks({ split: "train", suite: "v1" }),
      (err: unknown) =>
        err instanceof RlvrHubApiError && err.status === 503 && err.message === "Benchmark suite index unavailable",
    );
  });
});
