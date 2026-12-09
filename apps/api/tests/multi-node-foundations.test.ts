// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import {
  rewritePlaceholders,
  sqlBool,
  sqlNow,
  sqlParam,
  sqlUpsertClause,
} from "../src/database/repositories/sql-dialect.js";
import { RlvrHubStore, type RlvrEvalJob } from "../src/services/rlvr-store.js";
import { RlvrExternalWorkerDaemon } from "../src/services/rlvr-worker-daemon.js";
import {
  createBlobAndShardStoreFromEnv,
  LocalDiskBlobStore,
  S3CompatibleBlobStore,
} from "../src/services/storage/git-and-shard-store.js";

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function verifySigV4Request(
  req: http.IncomingMessage,
  body: Buffer,
  expectedAccessKey: string,
  secretKey: string,
  expectedRegion: string,
): { ok: boolean; reason?: string } {
  const auth = req.headers["authorization"];
  const amzDate = req.headers["x-amz-date"];
  const contentSha256 = req.headers["x-amz-content-sha256"];

  if (typeof auth !== "string" || !auth.startsWith("AWS4-HMAC-SHA256 ")) {
    return { ok: false, reason: "Missing or malformed Authorization header" };
  }
  if (typeof amzDate !== "string" || !/^\d{8}T\d{6}Z$/.test(amzDate)) {
    return { ok: false, reason: "Missing or malformed x-amz-date header" };
  }
  const expectedPayloadHash = crypto.createHash("sha256").update(body).digest("hex");
  if (contentSha256 !== expectedPayloadHash) {
    return { ok: false, reason: `x-amz-content-sha256 mismatch: ${String(contentSha256)} vs ${expectedPayloadHash}` };
  }

  const credMatch = auth.match(/Credential=([^,]+),\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]+)/);
  if (!credMatch) {
    return { ok: false, reason: "Cannot parse SigV4 Authorization parts" };
  }
  const [, credential, signedHeadersStr, providedSig] = credMatch;
  const credParts = credential!.split("/");
  if (
    credParts.length !== 5 ||
    credParts[0] !== expectedAccessKey ||
    credParts[2] !== expectedRegion ||
    credParts[3] !== "s3" ||
    credParts[4] !== "aws4_request"
  ) {
    return { ok: false, reason: `Unexpected credential scope: ${credential}` };
  }
  const dateStamp = credParts[1]!;
  const signedHeaders = signedHeadersStr!.split(";");
  const canonicalHeaders = signedHeaders.map((h) => `${h}:${String(req.headers[h] ?? "").trim()}\n`).join("");

  const parsedUrl = new URL(req.url || "/", `http://${req.headers.host}`);
  const queryPairs: Array<[string, string]> = [];
  for (const [k, v] of parsedUrl.searchParams.entries()) {
    queryPairs.push([k, v]);
  }
  queryPairs.sort(([aK, aV], [bK, bV]) => (aK === bK ? aV.localeCompare(bV) : aK.localeCompare(bK)));
  const canonicalQuery = queryPairs.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&");

  const canonicalRequest = [
    (req.method || "GET").toUpperCase(),
    parsedUrl.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeadersStr!,
    expectedPayloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${expectedRegion}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    crypto.createHash("sha256").update(canonicalRequest, "utf-8").digest("hex"),
  ].join("\n");

  const kDate = crypto.createHmac("sha256", `AWS4${secretKey}`).update(dateStamp, "utf-8").digest();
  const kRegion = crypto.createHmac("sha256", kDate).update(expectedRegion, "utf-8").digest();
  const kService = crypto.createHmac("sha256", kRegion).update("s3", "utf-8").digest();
  const kSigning = crypto.createHmac("sha256", kService).update("aws4_request", "utf-8").digest();
  const expectedSig = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf-8").digest("hex");

  if (providedSig !== expectedSig) {
    return { ok: false, reason: `Signature mismatch: ${providedSig} vs ${expectedSig}` };
  }
  return { ok: true };
}

test("Tier 2 Multi-Node Foundations", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "multi-node-foundations-"));

  t.after(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  await t.test("LocalDiskBlobStore: CRUD, listPrefix, and path traversal rejection", async () => {
    const rootDir = path.join(tmpDir, "blobs");
    const store = new LocalDiskBlobStore(rootDir);

    assert.strictEqual(await store.exists("shards/part-01.bin"), false);
    assert.strictEqual(await store.getObject("shards/part-01.bin"), null);
    assert.strictEqual(await store.deleteObject("shards/part-01.bin"), false);

    const put1 = await store.putObject("shards/part-01.bin", Buffer.from("shard-alpha"), "application/octet-stream");
    assert.strictEqual(put1.key, "shards/part-01.bin");
    assert.strictEqual(put1.bytes, 11);
    assert.ok(put1.etag && put1.etag.length > 0);

    const put2 = await store.putObject("shards/part-02.bin", "shard-beta", "text/plain");
    assert.strictEqual(put2.bytes, 10);

    await store.putObject("git/org/repo.bundle", Buffer.from("BUNDLE"));

    assert.strictEqual(await store.exists("shards/part-01.bin"), true);
    const read1 = await store.getObject("shards/part-01.bin");
    assert.ok(read1);
    assert.strictEqual(read1.toString("utf-8"), "shard-alpha");

    const read2 = await store.getObject("shards/part-02.bin");
    assert.ok(read2);
    assert.strictEqual(read2.toString("utf-8"), "shard-beta");

    assert.deepEqual(await store.listPrefix("shards/"), ["shards/part-01.bin", "shards/part-02.bin"]);
    assert.deepEqual(await store.listPrefix("shards/part-0"), ["shards/part-01.bin", "shards/part-02.bin"]);
    assert.deepEqual(await store.listPrefix(""), ["git/org/repo.bundle", "shards/part-01.bin", "shards/part-02.bin"]);

    assert.strictEqual(await store.deleteObject("shards/part-01.bin"), true);
    assert.strictEqual(await store.exists("shards/part-01.bin"), false);
    assert.strictEqual(await store.getObject("shards/part-01.bin"), null);
    assert.strictEqual(await store.deleteObject("shards/part-01.bin"), false);

    // Path traversal & escaping checks
    for (const badKey of [
      "../outside.txt",
      "shards/../../outside.txt",
      "bad\0key.bin",
      "/etc/passwd",
      "C:\\escape.bin",
      "",
    ]) {
      await assert.rejects(() => store.putObject(badKey, "x"), /Invalid blob key|Path traversal/);
      await assert.rejects(() => store.getObject(badKey), /Invalid blob key|Path traversal/);
      await assert.rejects(() => store.exists(badKey), /Invalid blob key|Path traversal/);
      await assert.rejects(() => store.deleteObject(badKey), /Invalid blob key|Path traversal/);
    }
    await assert.rejects(() => store.listPrefix("../outside"), /Invalid blob key|Path traversal/);

    // Symlink escape check
    const outsideDir = path.join(tmpDir, "outside-secret");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret");
    fs.symlinkSync(outsideDir, path.join(rootDir, "evil-link"));
    await assert.rejects(() => store.getObject("evil-link/secret.txt"), /symlink escape/i);
    await assert.rejects(() => store.putObject("evil-link/pwn.txt", "x"), /symlink escape/i);

    // Env factory fallback to local
    const envStore = createBlobAndShardStoreFromEnv(path.join(tmpDir, "env-local"));
    assert.ok(envStore instanceof LocalDiskBlobStore);
  });

  await t.test("S3CompatibleBlobStore: AWS SigV4 signing and PUT/GET/HEAD/DELETE/LIST round-trip", async () => {
    const bucket = "test-bucket";
    const region = "us-east-1";
    const accessKeyId = "AKIA_TEST_KEY";
    const secretAccessKey = "SECRET_TEST_KEY_12345";

    const objects = new Map<string, { body: Buffer; etag: string }>();
    const observedAuthHeaders: string[] = [];
    const observedShaHeaders: string[] = [];
    let lastSigError: string | null = null;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const sigCheck = verifySigV4Request(req, body, accessKeyId, secretAccessKey, region);
        if (!sigCheck.ok) {
          lastSigError = sigCheck.reason ?? "Invalid signature";
          res.writeHead(403, { "Content-Type": "application/xml" });
          res.end(`<Error><Code>SignatureDoesNotMatch</Code><Message>${lastSigError}</Message></Error>`);
          return;
        }

        observedAuthHeaders.push(String(req.headers["authorization"]));
        observedShaHeaders.push(String(req.headers["x-amz-content-sha256"]));

        const parsed = new URL(req.url || "/", `http://${req.headers.host}`);
        const prefixPath = `/${bucket}`;

        if (req.method === "GET" && parsed.pathname === prefixPath && parsed.searchParams.get("list-type") === "2") {
          const prefix = parsed.searchParams.get("prefix") ?? "";
          const matching = Array.from(objects.keys())
            .filter((k) => k.startsWith(prefix))
            .sort();
          const contents = matching.map((k) => `<Contents><Key>${k.replace(/&/g, "&amp;")}</Key></Contents>`).join("");
          res.writeHead(200, { "Content-Type": "application/xml" });
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
          );
          return;
        }

        if (!parsed.pathname.startsWith(`${prefixPath}/`)) {
          res.writeHead(404).end();
          return;
        }
        const key = decodeURIComponent(parsed.pathname.slice(prefixPath.length + 1));

        if (req.method === "PUT") {
          const etag = crypto.createHash("md5").update(body).digest("hex");
          objects.set(key, { body, etag });
          res.writeHead(200, { ETag: `"${etag}"` }).end();
          return;
        }

        if (req.method === "HEAD") {
          const obj = objects.get(key);
          if (!obj) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { "Content-Length": String(obj.body.length), ETag: `"${obj.etag}"` }).end();
          return;
        }

        if (req.method === "GET") {
          const obj = objects.get(key);
          if (!obj) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.end(obj.body);
          return;
        }

        if (req.method === "DELETE") {
          const existed = objects.delete(key);
          res.writeHead(existed ? 204 : 404).end();
          return;
        }

        res.writeHead(405).end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const endpoint = `http://127.0.0.1:${addr.port}`;

    try {
      const s3 = new S3CompatibleBlobStore({
        endpoint,
        region,
        bucket,
        accessKeyId,
        secretAccessKey,
        forcePathStyle: true,
      });

      assert.strictEqual(await s3.exists("shards/node-1/chunk.bin"), false);
      assert.strictEqual(await s3.getObject("shards/node-1/chunk.bin"), null);

      const payload = Buffer.from("distributed-shard-payload-01");
      const putRes = await s3.putObject("shards/node-1/chunk.bin", payload, "application/octet-stream");
      assert.strictEqual(putRes.key, "shards/node-1/chunk.bin");
      assert.strictEqual(putRes.bytes, payload.length);
      assert.ok(putRes.etag);

      await s3.putObject("shards/node-1/a&b.bin", "xml-entity-test");

      assert.strictEqual(await s3.exists("shards/node-1/chunk.bin"), true);
      const got = await s3.getObject("shards/node-1/chunk.bin");
      assert.ok(got);
      assert.strictEqual(got.toString("utf-8"), "distributed-shard-payload-01");

      const listed = await s3.listPrefix("shards/node-1/");
      assert.deepEqual(listed, ["shards/node-1/a&b.bin", "shards/node-1/chunk.bin"]);

      assert.strictEqual(await s3.deleteObject("shards/node-1/chunk.bin"), true);
      assert.strictEqual(await s3.deleteObject("shards/node-1/chunk.bin"), false);
      assert.strictEqual(await s3.exists("shards/node-1/chunk.bin"), false);

      assert.strictEqual(lastSigError, null);
      assert.ok(observedAuthHeaders.length >= 6);
      assert.ok(observedAuthHeaders.every((h) => h.startsWith("AWS4-HMAC-SHA256 ")));
      const expectedPayloadHash = crypto.createHash("sha256").update(payload).digest("hex");
      assert.ok(observedShaHeaders.includes(expectedPayloadHash));

      // Verify env factory produces S3CompatibleBlobStore when BLOB_STORE_BACKEND=s3
      const prevEnv = {
        FEATURE_FLAG_S3_STORAGE: process.env["FEATURE_FLAG_S3_STORAGE"],
        BLOB_STORE_BACKEND: process.env["BLOB_STORE_BACKEND"],
        BLOB_S3_BUCKET: process.env["BLOB_S3_BUCKET"],
        BLOB_S3_ENDPOINT: process.env["BLOB_S3_ENDPOINT"],
        BLOB_S3_ACCESS_KEY_ID: process.env["BLOB_S3_ACCESS_KEY_ID"],
        BLOB_S3_SECRET_ACCESS_KEY: process.env["BLOB_S3_SECRET_ACCESS_KEY"],
      };
      try {
        process.env["FEATURE_FLAG_S3_STORAGE"] = "true";
        process.env["BLOB_STORE_BACKEND"] = "s3";
        process.env["BLOB_S3_BUCKET"] = bucket;
        process.env["BLOB_S3_ENDPOINT"] = endpoint;
        process.env["BLOB_S3_ACCESS_KEY_ID"] = accessKeyId;
        process.env["BLOB_S3_SECRET_ACCESS_KEY"] = secretAccessKey;
        const envS3 = createBlobAndShardStoreFromEnv();
        assert.ok(envS3 instanceof S3CompatibleBlobStore);
        assert.strictEqual(await envS3.exists("shards/node-1/a&b.bin"), true);
      } finally {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) Reflect.deleteProperty(process.env, k);
          else process.env[k] = v;
        }
      }
    } finally {
      server.close();
    }
  });

  await t.test(
    "RlvrExternalWorkerDaemon: tickOnce reclaims stale running jobs, completes queued jobs, and records failures",
    async () => {
      const dbDir = path.join(tmpDir, "rlvr-db");
      fs.mkdirSync(dbDir, { recursive: true });
      const libDb = new LibraryDatabase(dbDir);

      try {
        const hubStore = new RlvrHubStore({ database: libDb.db });
        const now = Date.now();

        const staleRunningJob: RlvrEvalJob = {
          jobId: "job-stale-1",
          envId: "modelscript/rlvr-buck-controller",
          modelId: "agent-stale",
          seed: 1,
          turns: 1,
          status: "running",
          createdAtMs: now - 180_000,
          updatedAtMs: now - 120_000,
        };
        const queuedJob: RlvrEvalJob = {
          jobId: "job-queued-2",
          envId: "modelscript/rlvr-buck-controller",
          modelId: "agent-queued",
          seed: 2,
          turns: 1,
          status: "queued",
          createdAtMs: now - 20_000,
          updatedAtMs: now - 20_000,
        };
        const failingJob: RlvrEvalJob = {
          jobId: "job-failing-3",
          envId: "modelscript/rlvr-buck-controller",
          modelId: "agent-fail",
          seed: 3,
          turns: 1,
          status: "queued",
          createdAtMs: now - 10_000,
          updatedAtMs: now - 10_000,
        };

        hubStore.enqueueEvalJob(staleRunningJob);
        hubStore.enqueueEvalJob(queuedJob);
        hubStore.enqueueEvalJob(failingJob);

        const evaluatedIds: string[] = [];
        const daemon = new RlvrExternalWorkerDaemon({
          hubStore,
          maxConcurrent: 4,
          pollIntervalMs: 50,
          staleReclaimMs: 60_000,
          evaluateJob: async (job) => {
            evaluatedIds.push(job.jobId);
            if (job.jobId === "job-failing-3") {
              throw new Error("Simulated verifier crash");
            }
            const cert = {
              certificateId: `cert-${job.jobId}`,
              verdictSha256: "abc123",
              manifestSha256: "def456",
              timestampMs: Date.now(),
              keyId: "rlvr_ed25519_test",
              algorithm: "Ed25519" as const,
              signatureBase64: "sig==",
            };
            return {
              evaluation: {
                passed: true,
                hardPass: true,
                reward: 1.0,
                failedGate: null,
                stlMargin: 0.42,
                gates: [],
                certificate: cert,
              },
              certificate: cert,
            };
          },
        });

        const tickResult = await daemon.tickOnce();
        assert.deepEqual(tickResult, {
          reclaimed: 1,
          claimed: 3,
          completed: 2,
          failed: 1,
        });
        assert.strictEqual(evaluatedIds.length, 3);

        // Verify persistence in a fresh RlvrHubStore reading directly from SQLite
        const freshStore = new RlvrHubStore({ database: libDb.db });
        const job1 = freshStore.getEvalJob("job-stale-1");
        assert.ok(job1);
        assert.strictEqual(job1.status, "completed");
        assert.strictEqual(job1.result?.reward, 1.0);
        assert.strictEqual(job1.certificate?.certificateId, "cert-job-stale-1");

        const job2 = freshStore.getEvalJob("job-queued-2");
        assert.ok(job2);
        assert.strictEqual(job2.status, "completed");
        assert.strictEqual(job2.result?.hardPass, true);
        assert.strictEqual(job2.certificate?.certificateId, "cert-job-queued-2");

        const job3 = freshStore.getEvalJob("job-failing-3");
        assert.ok(job3);
        assert.strictEqual(job3.status, "failed");
        assert.strictEqual(job3.error, "Simulated verifier crash");

        // Verify start() / stop() polling loop processes a newly enqueued job and shuts down cleanly
        hubStore.enqueueEvalJob({
          jobId: "job-polled-4",
          envId: "modelscript/rlvr-buck-controller",
          modelId: "agent-polled",
          seed: 4,
          turns: 1,
          status: "queued",
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        });

        daemon.start();
        assert.strictEqual(daemon.isRunning, true);
        for (let i = 0; i < 40; i++) {
          if (freshStore.getEvalJob("job-polled-4")?.status === "completed") break;
          await new Promise((r) => setTimeout(r, 20));
        }
        await daemon.stop();
        assert.strictEqual(daemon.isRunning, false);
        assert.strictEqual(freshStore.getEvalJob("job-polled-4")?.status, "completed");
      } finally {
        libDb.db.close();
      }
    },
  );

  await t.test("sql-dialect helpers for sqlite and postgres", () => {
    assert.strictEqual(sqlNow("sqlite"), "datetime('now')");
    assert.strictEqual(sqlNow("postgres"), "NOW()");

    assert.strictEqual(sqlParam("sqlite", 1), "?");
    assert.strictEqual(sqlParam("sqlite", 4), "?");
    assert.strictEqual(sqlParam("postgres", 1), "$1");
    assert.strictEqual(sqlParam("postgres", 4), "$4");
    assert.throws(() => sqlParam("postgres", 0), RangeError);

    assert.strictEqual(sqlBool("sqlite", true), 1);
    assert.strictEqual(sqlBool("sqlite", false), 0);
    assert.strictEqual(sqlBool("postgres", true), true);
    assert.strictEqual(sqlBool("postgres", false), false);

    assert.strictEqual(
      sqlUpsertClause("sqlite", ["id"], ["name", "updated_at"]),
      "ON CONFLICT (id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at",
    );
    assert.strictEqual(
      sqlUpsertClause("postgres", ["org_id", "user_id"], ["role"]),
      "ON CONFLICT (org_id, user_id) DO UPDATE SET role = excluded.role",
    );
    assert.strictEqual(
      sqlUpsertClause("postgres", ["user_id", "concept"], []),
      "ON CONFLICT (user_id, concept) DO NOTHING",
    );
    assert.throws(() => sqlUpsertClause("sqlite", [], ["a"]), /at least one conflict column/);

    const sampleSql =
      "SELECT id, \"col?name\" FROM users WHERE bio = 'what''s up? really?' AND org_id = ? AND active = ? -- why?\nAND role = ? /* hint? */";
    assert.strictEqual(rewritePlaceholders(sampleSql, "sqlite"), sampleSql);
    assert.strictEqual(
      rewritePlaceholders(sampleSql, "postgres"),
      "SELECT id, \"col?name\" FROM users WHERE bio = 'what''s up? really?' AND org_id = $1 AND active = $2 -- why?\nAND role = $3 /* hint? */",
    );
  });
});
