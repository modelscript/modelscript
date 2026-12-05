// SPDX-License-Identifier: AGPL-3.0-or-later

process.env["NODE_ENV"] = "test";

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";
import WebSocket from "ws";

import { createApp, getHttpRequestMetrics } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JobQueue } from "../src/jobs.js";
import { JWT_SECRET, optionalAuth, requireAuth, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { expensiveReadLimiter, RedisRateLimitStore, shutdownRateLimiters } from "../src/middleware/rate-limiter.js";
import { createDatabaseAndBackupsRouter } from "../src/routes/admin/database-and-backups.js";
import { almRouter } from "../src/routes/alm.js";
import { createCredentialsAndSessionRouter } from "../src/routes/auth/credentials-and-session.js";
import { createOidcRouter } from "../src/routes/auth/oidc.js";
import { caeRouter } from "../src/routes/cae.js";
import { canvasRouter } from "../src/routes/canvas.js";
import { attachCollabWebSocket } from "../src/routes/collab-ws.js";
import { graphqlRouter } from "../src/routes/graphql.js";
import { ogRouter } from "../src/routes/og.js";
import { physicsRouter } from "../src/routes/physics.js";
import { provisioningRouter } from "../src/routes/provisioning.js";
import { pscadRouter } from "../src/routes/pscad.js";
import { rfqRouter } from "../src/routes/rfq.js";
import { simulateRouter } from "../src/routes/simulate.js";
import { sparqlRouter } from "../src/routes/sparql.js";
import { twinsRouter } from "../src/routes/twins.js";
import { attachCanvasWebSocket, CanvasRoomManager } from "../src/services/canvas-collab-service.js";
import { defaultOidcService } from "../src/services/oidc.js";
import { FactoryProvisioningService } from "../src/services/security/factory-provisioning-service.js";
import type { EngineeringQueryService } from "../src/services/spaces/engineering-query-service.js";
import type { WorkflowManifest } from "../src/services/workflows/workflow-parser.js";
import { executeWorkflowManifest, executeWorkflowManifestAsync } from "../src/services/workflows/workflow-runner.js";
import { LibraryStorage } from "../src/storage.js";

test("Workstream 2 Security, Auth, Canvas, Workflow & Reliability Hardening", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws2-hardening-"));
  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  const storage = new LibraryStorage(path.join(tmpDir, "storage"));
  const app = createApp({ database: db, storage, enableWorkers: false });

  t.after(() => {
    try {
      db.close();
    } catch {
      // Ignore close error during cleanup
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const adminUser = db.createUser("ws2_admin", "ws2_admin@modelscript.test", "hash", {
    accountType: "admin",
    emailVerified: true,
    initialCredits: 1000,
  });
  const normalUser = db.createUser("ws2_user", "ws2_user@modelscript.test", "hash", {
    accountType: "user",
    emailVerified: true,
    initialCredits: 1000,
  });

  const makeToken = (user: { id: number; username: string; email: string }, role = "user", tokenVersion = 1) =>
    jwt.sign(
      { id: user.id, username: user.username, email: user.email, role, accountType: role, tokenVersion },
      JWT_SECRET,
      {
        algorithm: "HS256",
        expiresIn: "1h",
      },
    );

  const adminToken = makeToken(adminUser, "admin");
  const userToken = makeToken(normalUser, "user");

  await t.test(
    "B-1: workflow-runner gates shell step.run in production behind ENABLE_UNSANDBOXED_WORKFLOW_RUNNER=true",
    async () => {
      const manifest: WorkflowManifest = {
        provider: "github",
        filePath: ".github/workflows/test.yml",
        name: "Shell Gate Test",
        triggers: ["push"],
        env: {},
        jobs: new Map([
          [
            "build",
            {
              id: "build",
              name: "Build",
              needs: [],
              env: {},
              steps: [{ name: "Echo", run: "echo hello-world" }],
            },
          ],
        ]),
      };

      const prevEnv = process.env["NODE_ENV"];
      const prevOptIn = process.env["ENABLE_UNSANDBOXED_WORKFLOW_RUNNER"];
      process.env["NODE_ENV"] = "production";
      delete process.env["ENABLE_UNSANDBOXED_WORKFLOW_RUNNER"];

      try {
        const syncBlocked = executeWorkflowManifest({ repoPath: tmpDir, ref: "HEAD", manifest });
        assert.equal(syncBlocked.status, "failed");
        assert.match(syncBlocked.logs, /ENABLE_UNSANDBOXED_WORKFLOW_RUNNER=true/);

        const asyncBlocked = await executeWorkflowManifestAsync({ repoPath: tmpDir, ref: "HEAD", manifest });
        assert.equal(asyncBlocked.status, "failed");
        assert.match(asyncBlocked.logs, /ENABLE_UNSANDBOXED_WORKFLOW_RUNNER=true/);

        process.env["ENABLE_UNSANDBOXED_WORKFLOW_RUNNER"] = "true";
        const asyncAllowed = await executeWorkflowManifestAsync({ repoPath: tmpDir, ref: "HEAD", manifest });
        assert.equal(asyncAllowed.status, "passed");
        assert.match(asyncAllowed.logs, /hello-world/);
      } finally {
        process.env["NODE_ENV"] = prevEnv;
        if (prevOptIn === undefined) delete process.env["ENABLE_UNSANDBOXED_WORKFLOW_RUNNER"];
        else process.env["ENABLE_UNSANDBOXED_WORKFLOW_RUNNER"] = prevOptIn;
      }
    },
  );

  await t.test(
    "B-9: canvas REST mutations requireAuth and canvas WS enforces Origin & auth in production",
    async () => {
      const manager = new CanvasRoomManager();
      const canvasApp = express();
      canvasApp.use(express.json());
      canvasApp.use("/api/v1/canvas", canvasRouter(manager));

      setAuthDatabase(db);

      const unauthPost = await request(canvasApp).post("/api/v1/canvas").send({ name: "Unauthorized Board" });
      assert.equal(unauthPost.status, 401);

      const authPost = await request(canvasApp)
        .post("/api/v1/canvas")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ id: "ws2-board", name: "Authorized Board" });
      assert.equal(authPost.status, 201);

      const unauthPut = await request(canvasApp).put("/api/v1/canvas/ws2-board").send(authPost.body.board);
      assert.equal(unauthPut.status, 401);

      const authPut = await request(canvasApp)
        .put("/api/v1/canvas/ws2-board")
        .set("Authorization", `Bearer ${userToken}`)
        .send(authPost.body.board);
      assert.equal(authPut.status, 200);

      const server = http.createServer(canvasApp);
      const wss = attachCanvasWebSocket(server, manager);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      const wsUrl = `ws://127.0.0.1:${port}/api/v1/canvas/stream`;

      const prevEnv = process.env["NODE_ENV"];
      const prevAllowed = process.env["CORS_ALLOWED_ORIGINS"];
      process.env["NODE_ENV"] = "production";
      process.env["CORS_ALLOWED_ORIGINS"] = `http://127.0.0.1:${port}`;

      try {
        // Cross-origin upgrade must be rejected with 403
        const evilOriginStatus = await new Promise<number>((resolve, reject) => {
          const ws = new WebSocket(wsUrl, { headers: { Origin: "https://evil.example.com" } });
          ws.on("unexpected-response", (_req, res) => {
            resolve(res.statusCode ?? 0);
            ws.terminate();
          });
          ws.on("open", () => reject(new Error("Should not allow cross-origin WS in production")));
          ws.on("error", () => {});
        });
        assert.equal(evilOriginStatus, 403);

        // Missing auth token must be rejected with 401
        const unauthStatus = await new Promise<number>((resolve, reject) => {
          const ws = new WebSocket(wsUrl, { headers: { Origin: `http://127.0.0.1:${port}` } });
          ws.on("unexpected-response", (_req, res) => {
            resolve(res.statusCode ?? 0);
            ws.terminate();
          });
          ws.on("open", () => reject(new Error("Should not allow unauthenticated WS in production")));
          ws.on("error", () => {});
        });
        assert.equal(unauthStatus, 401);

        // Valid Bearer token + allowed Origin succeeds
        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(wsUrl, {
            headers: {
              Origin: `http://127.0.0.1:${port}`,
              Authorization: `Bearer ${userToken}`,
            },
          });
          ws.on("open", () => {
            ws.close();
            resolve();
          });
          ws.on("unexpected-response", (_req, res) => reject(new Error(`Unexpected status ${res.statusCode}`)));
          ws.on("error", reject);
        });
      } finally {
        process.env["NODE_ENV"] = prevEnv;
        if (prevAllowed === undefined) delete process.env["CORS_ALLOWED_ORIGINS"];
        else process.env["CORS_ALLOWED_ORIGINS"] = prevAllowed;
        wss.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  await t.test(
    "B-18 & H1/H2/H7/M1/M2: headers, requestId, CSP, /uploads, /static/embed.js, /dev/reset, /health/ready",
    async () => {
      const healthRes = await request(app).get("/health").set("X-Request-Id", "corr-id-123");
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers["x-powered-by"], undefined);
      assert.equal(healthRes.headers["x-request-id"], "corr-id-123");

      const csp = healthRes.headers["content-security-policy"] ?? "";
      const scriptSrcMatch = csp.match(/script-src\s+([^;]+)/);
      assert.ok(scriptSrcMatch, "CSP must define script-src");
      assert.ok(!scriptSrcMatch[1]!.includes("'unsafe-eval'"), "script-src must not contain 'unsafe-eval'");
      assert.ok(!scriptSrcMatch[1]!.includes("https:"), "script-src must not contain wildcard https:");

      // /static/embed.js must ignore untrusted x-forwarded-host and prefer PUBLIC_URL
      const prevPub = process.env["PUBLIC_URL"];
      const prevTrusted = process.env["TRUSTED_PROXY_IPS"];
      try {
        delete process.env["PUBLIC_URL"];
        process.env["TRUSTED_PROXY_IPS"] = "10.0.0.1";
        const embedUntrusted = await request(app)
          .get("/static/embed.js")
          .set("Host", "api.local:3001")
          .set("X-Forwarded-Host", "attacker.evil")
          .set("X-Forwarded-Proto", "https");
        assert.equal(embedUntrusted.status, 200);
        assert.ok(!embedUntrusted.text.includes("attacker.evil"));
        assert.ok(embedUntrusted.text.includes("api.local:3001"));

        process.env["PUBLIC_URL"] = "https://canonical.example.org";
        const embedCanonical = await request(app).get("/static/embed.js");
        assert.equal(embedCanonical.status, 200);
        assert.ok(embedCanonical.text.includes("https://canonical.example.org"));
      } finally {
        if (prevPub === undefined) delete process.env["PUBLIC_URL"];
        else process.env["PUBLIC_URL"] = prevPub;
        if (prevTrusted === undefined) delete process.env["TRUSTED_PROXY_IPS"];
        else process.env["TRUSTED_PROXY_IPS"] = prevTrusted;
      }

      // /uploads sets Content-Security-Policy: sandbox and X-Content-Type-Options: nosniff
      const uploadsDir = path.resolve(process.cwd(), "uploads");
      const createdUploadsDir = !fs.existsSync(uploadsDir);
      if (createdUploadsDir) fs.mkdirSync(uploadsDir, { recursive: true });
      const sampleUpload = path.join(uploadsDir, "ws2-test-upload.html");
      fs.writeFileSync(sampleUpload, "<script>alert(1)</script>", "utf8");
      try {
        const upStaticRes = await request(app).get("/uploads/ws2-test-upload.html");
        assert.equal(upStaticRes.status, 200);
        assert.equal(upStaticRes.headers["x-content-type-options"], "nosniff");
        assert.equal(upStaticRes.headers["content-security-policy"], "sandbox");
      } finally {
        fs.rmSync(sampleUpload, { force: true });
        if (createdUploadsDir) {
          try {
            fs.rmdirSync(uploadsDir);
          } catch {
            // ignore if non-empty
          }
        }
      }

      // /health/ready returns 200 with SELECT 1 probe when open, and 503 sanitized in production when DB is closed
      const readyOk = await request(app).get("/health/ready");
      assert.equal(readyOk.status, 200);
      assert.equal(readyOk.body.ready, true);

      const closedDb = new LibraryDatabase(path.join(tmpDir, "closed-db"));
      const closedApp = createApp({ database: closedDb, storage, enableWorkers: false });
      closedDb.close();
      const prevEnv = process.env["NODE_ENV"];
      process.env["NODE_ENV"] = "production";
      process.env["ENABLE_DEV_RESET"] = "true";
      try {
        const readyClosed = await request(closedApp).get("/health/ready");
        assert.equal(readyClosed.status, 503);
        assert.equal(readyClosed.body.ready, false);

        // /api/v1/dev/reset is hard-blocked in production even when ENABLE_DEV_RESET=true
        const prodApp = createApp({ database: db, storage, enableWorkers: false });
        const devResetRes = await request(prodApp).post("/api/v1/dev/reset");
        assert.equal(devResetRes.status, 403);
      } finally {
        process.env["NODE_ENV"] = prevEnv;
        delete process.env["ENABLE_DEV_RESET"];
      }
    },
  );

  await t.test(
    "H3 & H5 & M5: AUDIT_HMAC_SECRET required in production & optionalAuth overwrites demoted role",
    async () => {
      const prevEnv = process.env["NODE_ENV"];
      const prevAuditSecret = process.env["AUDIT_HMAC_SECRET"];
      process.env["NODE_ENV"] = "production";
      delete process.env["AUDIT_HMAC_SECRET"];
      try {
        assert.throws(() => {
          db.logAudit({ actorId: adminUser.id, action: "test", resourceType: "system" });
        }, /AUDIT_HMAC_SECRET/);

        assert.throws(() => {
          db.verifyAuditLogChain();
        }, /AUDIT_HMAC_SECRET/);

        process.env["AUDIT_HMAC_SECRET"] = "msx-audit-chain-v1";
        assert.throws(() => {
          db.verifyAuditLogChain();
        }, /AUDIT_HMAC_SECRET/);
      } finally {
        process.env["NODE_ENV"] = prevEnv;
        if (prevAuditSecret === undefined) delete process.env["AUDIT_HMAC_SECRET"];
        else process.env["AUDIT_HMAC_SECRET"] = prevAuditSecret;
      }

      // Demoted admin with a stale role: "admin" JWT must have role overwritten to DB account_type ("user") in optionalAuth
      const demotedUser = db.createUser("ws2_demoted", "ws2_demoted@modelscript.test", "hash", {
        accountType: "admin",
        emailVerified: true,
      });
      const staleAdminJwt = makeToken(demotedUser, "admin");
      db.db.prepare("UPDATE users SET account_type = 'user' WHERE id = ?").run(demotedUser.id);

      const roleApp = express();
      setAuthDatabase(db);
      roleApp.get("/who", optionalAuth, (req, res) => {
        res.json({ role: req.user?.role, accountType: req.user?.accountType });
      });
      const whoRes = await request(roleApp).get("/who").set("Authorization", `Bearer ${staleAdminJwt}`);
      assert.equal(whoRes.status, 200);
      assert.equal(whoRes.body.role, "user");
      assert.equal(whoRes.body.accountType, "user");

      // Reject alg=none forged token in requireAuth
      roleApp.get("/protected", requireAuth, (_req, res) => res.json({ ok: true }));
      const forgedNone = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ id: adminUser.id, role: "admin" })).toString("base64url")}.`;
      const noneRes = await request(roleApp).get("/protected").set("Authorization", `Bearer ${forgedNone}`);
      assert.equal(noneRes.status, 401);
    },
  );

  await t.test(
    "MCP: POST /api/v1/mcp/messages requires auth unconditionally (staging/non-production included)",
    async () => {
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      const controller = new AbortController();
      const prevEnv = process.env["NODE_ENV"];
      const prevMcpFlag = process.env["FEATURE_FLAG_MCP_GATEWAY_SSE"];
      process.env["FEATURE_FLAG_MCP_GATEWAY_SSE"] = "true";
      try {
        const sseRes = await fetch(`http://127.0.0.1:${port}/api/v1/mcp/sse?token=${userToken}`, {
          headers: { Accept: "text/event-stream" },
          signal: controller.signal,
        });
        assert.equal(sseRes.status, 200);
        const reader = sseRes.body?.getReader();
        assert.ok(reader);
        const { value } = await reader.read();
        const text = new TextDecoder().decode(value);
        const match = text.match(/sessionId=([a-zA-Z0-9_-]+)/);
        assert.ok(match?.[1], `Expected sessionId in SSE endpoint event, got: ${text}`);

        process.env["NODE_ENV"] = "staging";
        const unauthMsgRes = await fetch(`http://127.0.0.1:${port}/api/v1/mcp/messages?sessionId=${match[1]}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        assert.equal(unauthMsgRes.status, 401);
      } finally {
        process.env["NODE_ENV"] = prevEnv;
        if (prevMcpFlag === undefined) delete process.env["FEATURE_FLAG_MCP_GATEWAY_SSE"];
        else process.env["FEATURE_FLAG_MCP_GATEWAY_SSE"] = prevMcpFlag;
        controller.abort();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  await t.test(
    "Reliability: JobQueue maxQueueDepth, BackupRepository streaming SHA-256, Prometheus HTTP metrics, simulate/pscad caps",
    async () => {
      // 1. JobQueue maxQueueDepth
      const q = new JobQueue({ concurrency: 1, maxQueueDepth: 2 });
      let releaseBlocker!: () => void;
      const blocker = new Promise<void>((r) => {
        releaseBlocker = r;
      });
      q.enqueue("j0", () => blocker);
      q.enqueue("j1", async () => {});
      q.enqueue("j2", async () => {});
      assert.throws(() => {
        q.enqueue("j3", async () => {});
      }, /capacity exceeded/i);
      releaseBlocker();
      q.clear();

      // 2. BackupRepository createHotBackup & listBackups SHA-256
      const backup = db.createHotBackup("ws2-stream");
      assert.match(backup.sha256, /^[a-f0-9]{64}$/);
      const listed = db.listBackups().find((b) => b.fileName === backup.fileName);
      assert.equal(listed?.sha256, backup.sha256);

      // 3. Prometheus /api/v1/admin/metrics exposes HTTP request/error/latency metrics
      const httpSnap = getHttpRequestMetrics();
      assert.ok(httpSnap.totalRequests >= 1);
      const metricsRes = await request(app).get("/api/v1/admin/metrics").set("Authorization", `Bearer ${adminToken}`);
      assert.equal(metricsRes.status, 200);
      assert.ok(metricsRes.text.includes("modelscript_http_requests_total"));
      assert.ok(metricsRes.text.includes("modelscript_http_requests_errors_total"));
      assert.ok(metricsRes.text.includes("modelscript_http_request_duration_ms_avg"));
      assert.ok(metricsRes.text.includes("modelscript_audit_chain_valid 1"));

      // 4. simulate.ts rejects oversized modelSource
      const simApp = express();
      simApp.use(express.json({ limit: "5mb" }));
      simApp.use("/api/v1", simulateRouter(storage, q, db));
      const hugeSource = "model M\n" + "a".repeat(2 * 1024 * 1024 + 100) + "\nend M;";
      const simRes = await request(simApp).post("/api/v1/simulate").send({ modelName: "M", modelSource: hugeSource });
      assert.equal(simRes.status, 413);

      // 5. pscad.ts rejects oversized documentText
      const pscadApp = express();
      pscadApp.use(express.json({ limit: "10mb" }));
      pscadApp.use("/api/v1/pscad", pscadRouter());
      const pscadRes = await request(pscadApp)
        .post("/api/v1/pscad/lint")
        .send({ documentText: "x".repeat(5 * 1024 * 1024 + 10) });
      assert.equal(pscadRes.status, 413);

      // 6. physics.ts upload streaming SHA-256 + cache works
      const physicsApp = express();
      physicsApp.use("/api/v1", physicsRouter(q, db));
      const stepPayload = Buffer.from(`ISO-10303-21; /* ${crypto.randomUUID()} */ END-ISO-10303-21;`);
      const expectedSha = crypto.createHash("sha256").update(stepPayload).digest("hex");
      const upRes = await request(physicsApp).post("/api/v1/physics/upload").attach("file", stepPayload, "ws2.step");
      assert.equal(upRes.status, 200);
      assert.equal(upRes.body.hash, expectedSha);
    },
  );

  await t.test(
    "Workstream B: ?token= query-string auth is disabled by default in production and opt-in via ALLOW_QUERY_STRING_TOKEN",
    async () => {
      const tokenApp = express();
      setAuthDatabase(db);
      tokenApp.get("/api/v1/jobs/1/stream", requireAuth, (_req, res) => res.json({ ok: true }));
      tokenApp.get("/api/v1/auth/me", requireAuth, (_req, res) => res.json({ ok: true }));

      const prevEnv = process.env["NODE_ENV"];
      const prevAllow = process.env["ALLOW_QUERY_STRING_TOKEN"];
      try {
        // Allowed in test/dev
        process.env["NODE_ENV"] = "test";
        delete process.env["ALLOW_QUERY_STRING_TOKEN"];
        const testStream = await request(tokenApp).get(`/api/v1/jobs/1/stream?token=${encodeURIComponent(userToken)}`);
        assert.equal(testStream.status, 200);

        // Rejected in production by default even on streaming routes
        process.env["NODE_ENV"] = "production";
        delete process.env["ALLOW_QUERY_STRING_TOKEN"];
        const prodStreamDenied = await request(tokenApp).get(
          `/api/v1/jobs/1/stream?token=${encodeURIComponent(userToken)}`,
        );
        assert.equal(prodStreamDenied.status, 401);

        const prodRestDenied = await request(tokenApp).get(`/api/v1/auth/me?token=${encodeURIComponent(userToken)}`);
        assert.equal(prodRestDenied.status, 401);

        // Opt-in via ALLOW_QUERY_STRING_TOKEN=true allows streaming routes in production, still blocks non-streaming
        process.env["ALLOW_QUERY_STRING_TOKEN"] = "true";
        const prodStreamAllowed = await request(tokenApp).get(
          `/api/v1/jobs/1/stream?token=${encodeURIComponent(userToken)}`,
        );
        assert.equal(prodStreamAllowed.status, 200);

        const prodRestStillDenied = await request(tokenApp).get(
          `/api/v1/auth/me?token=${encodeURIComponent(userToken)}`,
        );
        assert.equal(prodRestStillDenied.status, 401);
      } finally {
        process.env["NODE_ENV"] = prevEnv;
        if (prevAllow === undefined) delete process.env["ALLOW_QUERY_STRING_TOKEN"];
        else process.env["ALLOW_QUERY_STRING_TOKEN"] = prevAllow;
      }
    },
  );

  await t.test("Workstream B: 500 error sanitization hides internal SQLite/path details in production", async () => {
    const secretLeak = "SQLITE_CANTOPEN: /var/lib/modelscript/secret-internal.db";
    const prevEnv = process.env["NODE_ENV"];
    process.env["NODE_ENV"] = "production";
    setAuthDatabase(db);

    try {
      // 1. credentials-and-session.ts
      const failingAuthDb = {
        getInstanceSettings: () => {
          throw new Error(secretLeak);
        },
      } as unknown as LibraryDatabase;
      const authErrApp = express();
      authErrApp.use("/api/v1/auth", createCredentialsAndSessionRouter(failingAuthDb));
      const authConfigRes = await request(authErrApp).get("/api/v1/auth/config");
      assert.equal(authConfigRes.status, 500);
      assert.equal(authConfigRes.body.error, "Failed to load auth config");
      assert.ok(!JSON.stringify(authConfigRes.body).includes(secretLeak));

      // 2. admin/database-and-backups.ts
      const failingAdminDb = {
        migrationRunner: {
          getStatus: () => {
            throw new Error(secretLeak);
          },
        },
      } as unknown as LibraryDatabase;
      const adminErrApp = express();
      adminErrApp.use(
        "/api/v1",
        createDatabaseAndBackupsRouter({
          database: failingAdminDb,
          verifyAdminSudo: (_req, _res, next) => next(),
        }),
      );
      const adminStatusRes = await request(adminErrApp)
        .get("/api/v1/admin/db/status")
        .set("Authorization", `Bearer ${adminToken}`);
      assert.equal(adminStatusRes.status, 500);
      assert.equal(adminStatusRes.body.error, "Failed to fetch migration status");
      assert.ok(!JSON.stringify(adminStatusRes.body).includes(secretLeak));

      // 3. rfq.ts
      const failingEqService = {
        createEQ: () => {
          throw new Error(secretLeak);
        },
      } as unknown as EngineeringQueryService;
      const rfqErrApp = express();
      rfqErrApp.use(express.json());
      rfqErrApp.use("/api/v1/spaces", rfqRouter(failingEqService));
      const rfqRes = await request(rfqErrApp)
        .post("/api/v1/spaces/space-1/eq")
        .set("Authorization", `Bearer ${userToken}`)
        .send({
          revision: "1.0.0",
          boardCoordinates: { x: 1, y: 2 },
          layer: "F.Cu",
          title: "Check clearance",
          description: "Detail",
        });
      assert.equal(rfqRes.status, 500);
      assert.equal(rfqRes.body.error, "Failed to file EQ");
      assert.ok(!JSON.stringify(rfqRes.body).includes(secretLeak));

      // 4. twins.ts
      const failingTwinDb = {
        getTwin: () => {
          throw new Error(secretLeak);
        },
      } as unknown as LibraryDatabase;
      const twinsErrApp = express();
      twinsErrApp.use(express.json());
      twinsErrApp.use("/api/v1/twins", twinsRouter(failingTwinDb));
      const twinAdaptRes = await request(twinsErrApp)
        .post("/api/v1/twins/1/adapt")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ reason: "test" });
      assert.equal(twinAdaptRes.status, 500);
      assert.equal(twinAdaptRes.body.error, "Failed to calibrate digital twin");
      assert.ok(!JSON.stringify(twinAdaptRes.body).includes(secretLeak));

      // 5. cae.ts
      const caeQueue = new JobQueue({ concurrency: 1 });
      const failingCaeDb = {
        getUserCompletedHpcJobs: () => {
          throw new Error(secretLeak);
        },
      } as unknown as LibraryDatabase;
      const caeErrApp = express();
      caeErrApp.use("/api/v1", optionalAuth, caeRouter(caeQueue, failingCaeDb));
      const caeRes = await request(caeErrApp).get("/api/v1/cae/user-jobs").set("Authorization", `Bearer ${userToken}`);
      caeQueue.clear();
      assert.equal(caeRes.status, 500);
      assert.equal(caeRes.body.error, "Failed to list CAE jobs");
      assert.ok(!JSON.stringify(caeRes.body).includes(secretLeak));
    } finally {
      process.env["NODE_ENV"] = prevEnv;
    }
  });

  await t.test("Workstream B: shutdownRateLimiters shuts down all 10 RedisRateLimitStore instances", () => {
    const origShutdown = RedisRateLimitStore.prototype.shutdown;
    const prefixes: string[] = [];
    RedisRateLimitStore.prototype.shutdown = function (this: RedisRateLimitStore): void {
      prefixes.push(this.prefix);
      origShutdown.call(this);
    };
    try {
      shutdownRateLimiters();
      assert.equal(prefixes.length, 10);
      assert.deepEqual(prefixes.slice().sort(), [
        "rl:ai:",
        "rl:api:",
        "rl:auth:",
        "rl:billing:",
        "rl:expensive-read:",
        "rl:publish:",
        "rl:sim:",
        "rl:social-engage:",
        "rl:social-write:",
        "rl:waitlist:",
      ]);
    } finally {
      RedisRateLimitStore.prototype.shutdown = origShutdown;
    }
  });

  await t.test(
    "WS1 CRIT-1: /api/v1/alm requires auth, blocks SSRF targets, and fails closed on webhooks in prod",
    async () => {
      setAuthDatabase(db);
      const almApp = express();
      almApp.use("/api/v1/alm", almRouter());

      // 1. Unauthenticated /discover, /pull, /push -> 401
      for (const ep of ["/api/v1/alm/discover", "/api/v1/alm/pull", "/api/v1/alm/push"]) {
        const unauth = await request(almApp).post(ep).send({ spec: "jira+https://jira.example.com/browse/ENG-1" });
        assert.equal(unauth.status, 401, `Expected 401 for unauthenticated ${ep}`);
      }

      // 2. Authenticated /discover targeting loopback/metadata IP -> SSRF blocked (502 with SSRF error)
      const ssrfRes = await request(almApp)
        .post("/api/v1/alm/discover")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ spec: "jira+https://127.0.0.1:9999/browse/ENG-1" });
      assert.equal(ssrfRes.status, 502);
      assert.match(String(ssrfRes.body.error), /Forbidden|SSRF/i);

      const metadataRes = await request(almApp)
        .post("/api/v1/alm/discover")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ spec: "oslc+http://169.254.169.254/latest/meta-data/" });
      assert.equal(metadataRes.status, 502);
      assert.match(String(metadataRes.body.error), /Forbidden|SSRF/i);

      // 3. Webhook fail-closed in production when ALM_WEBHOOK_SECRET is unset
      const prevEnv = process.env["NODE_ENV"];
      const prevSecret = process.env["ALM_WEBHOOK_SECRET"];
      try {
        process.env["NODE_ENV"] = "production";
        delete process.env["ALM_WEBHOOK_SECRET"];
        const noSecretRes = await request(almApp)
          .post("/api/v1/alm/webhook/jira")
          .send({ webhookEvent: "jira:issue_updated", issue: { key: "ENG-1" } });
        assert.equal(noSecretRes.status, 503);

        // With ALM_WEBHOOK_SECRET, verifies HMAC over rawBody (even with custom JSON spacing)
        process.env["ALM_WEBHOOK_SECRET"] = "alm-test-secret-123";
        const rawJson = '{  "webhookEvent": "jira:issue_updated",  "issue": { "key": "ENG-42" } }';
        const sig = `sha256=${crypto.createHmac("sha256", "alm-test-secret-123").update(rawJson).digest("hex")}`;

        const badSigRes = await request(almApp)
          .post("/api/v1/alm/webhook/jira")
          .set("Content-Type", "application/json")
          .set("x-hub-signature-256", "sha256=" + "0".repeat(64))
          .send(rawJson);
        assert.equal(badSigRes.status, 401);

        const goodSigRes = await request(almApp)
          .post("/api/v1/alm/webhook/jira")
          .set("Content-Type", "application/json")
          .set("x-hub-signature-256", sig)
          .send(rawJson);
        assert.equal(goodSigRes.status, 202);
        assert.deepEqual(goodSigRes.body.event.affectedIds, ["ENG-42"]);
      } finally {
        process.env["NODE_ENV"] = prevEnv;
        if (prevSecret === undefined) delete process.env["ALM_WEBHOOK_SECRET"];
        else process.env["ALM_WEBHOOK_SECRET"] = prevSecret;
      }
    },
  );

  await t.test("WS1 CRIT-2: /api/v1/provisioning requires admin and sanitizes 500 errors", async () => {
    setAuthDatabase(db);
    const provApp = express();
    provApp.use(express.json());
    const failingProv = {
      getBatch: () => {
        throw new Error("SQLITE_CORRUPT: /var/lib/prov/internal.db");
      },
      quarantineDevice: () => {
        throw new Error("SQLITE_CORRUPT: /var/lib/prov/internal.db");
      },
    } as unknown as FactoryProvisioningService;
    provApp.use("/api/v1/provisioning", provisioningRouter(failingProv));

    await request(provApp).get("/api/v1/provisioning/batch/b1").expect(401);
    await request(provApp).get("/api/v1/provisioning/batch/b1").set("Authorization", `Bearer ${userToken}`).expect(403);
    await request(provApp)
      .post("/api/v1/provisioning/device/d1/quarantine")
      .set("Authorization", `Bearer ${userToken}`)
      .expect(403);

    const prevEnv = process.env["NODE_ENV"];
    process.env["NODE_ENV"] = "production";
    try {
      const errRes = await request(provApp)
        .get("/api/v1/provisioning/batch/b1")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(500);
      assert.equal(errRes.body.error, "Failed to fetch provisioning batch");
      assert.ok(!JSON.stringify(errRes.body).includes("/var/lib/prov/internal.db"));
    } finally {
      process.env["NODE_ENV"] = prevEnv;
    }
  });

  await t.test(
    "WS1 HIGH: rfqRouter(database) enforces space ACLs, derives authorId, sanitizes Content-Disposition, and bounds store",
    async () => {
      setAuthDatabase(db);
      const otherUser = db.createUser("rfq_other", "rfq_other@modelscript.test", "hash", {
        accountType: "user",
        emailVerified: true,
      });
      const otherToken = makeToken(otherUser, "user");

      const ownerSpace = db.createSpace({
        ownerType: "user",
        userId: normalUser.id,
        slug: "private-rfq-space",
        name: "Private RFQ Space",
        visibility: "private",
      });

      // Unauthenticated rejected
      await request(app).get(`/api/v1/spaces/${ownerSpace.id}/rfq/latest`).expect(401);
      // Non-member rejected with 403
      await request(app)
        .get(`/api/v1/spaces/${ownerSpace.id}/rfq/latest`)
        .set("Authorization", `Bearer ${otherToken}`)
        .expect(403);
      await request(app)
        .post(`/api/v1/spaces/${ownerSpace.id}/eq`)
        .set("Authorization", `Bearer ${otherToken}`)
        .send({
          revision: "1.0.0",
          boardCoordinates: [1, 2],
          layer: "TopCopper",
          title: "Unauthorized EQ",
          description: "Should be blocked",
        })
        .expect(403);

      // Owner can create RFQ with malicious projectName and get sanitized Content-Disposition
      const sampleLayout = {
        traces: [],
        pads: [],
        vias: [],
        outline: {
          vertices: [
            [0, 0],
            [10, 0],
            [10, 10],
            [0, 10],
          ],
        },
        netlist: { totalPins: 0, totalConnections: 0, nets: [], components: [] },
      };
      await request(app)
        .post(`/api/v1/spaces/${ownerSpace.id}/rfq`)
        .set("Authorization", `Bearer ${userToken}`)
        .send({
          projectName: 'bad"\r\nX-Injected: evil',
          revision: "1.0/../../bad",
          layout: sampleLayout,
          bomComponents: [{ refDes: "U1", mpn: "STM32" }],
        })
        .expect(200);

      const dlRes = await request(app)
        .get(`/api/v1/spaces/${ownerSpace.id}/rfq/download`)
        .set("Authorization", `Bearer ${userToken}`)
        .expect(200);
      const disp = String(dlRes.headers["content-disposition"] ?? "");
      assert.ok(!disp.includes("\r") && !disp.includes("\n"));
      assert.match(disp, /^attachment; filename="[A-Za-z0-9._-]+_rfq\.tar"$/);

      // Derives authorId from req.user, ignoring spoofed authorId in body
      const eqRes = await request(app)
        .post(`/api/v1/spaces/${ownerSpace.id}/eq`)
        .set("Authorization", `Bearer ${userToken}`)
        .send({
          revision: "1.0.0",
          boardCoordinates: [1, 2],
          layer: "TopCopper",
          title: "Pad spacing",
          description: "Check clearance",
          authorId: "spoofed-admin-999",
        })
        .expect(201);
      assert.equal(eqRes.body.authorId, String(normalUser.id));
    },
  );

  await t.test("WS1 HIGH: OIDC callback fails closed on missing/mismatched nonce in production", async () => {
    const prevEnv = process.env["NODE_ENV"];
    const origExchange = defaultOidcService.exchangeCode.bind(defaultOidcService);
    const origVerify = defaultOidcService.verifyIdToken.bind(defaultOidcService);
    const oidcApp = express();
    oidcApp.use("/api/v1/auth", createOidcRouter(db));
    try {
      process.env["NODE_ENV"] = "production";
      defaultOidcService.exchangeCode = async () => ({ idToken: "dummy", accessToken: "dummy" });
      defaultOidcService.verifyIdToken = async () => ({
        sub: "oidc-nonce-sub",
        email: "oidc-nonce@modelscript.test",
      });

      // Missing oidc_nonce cookie and claim nonce -> 400 in production
      const missingRes = await request(oidcApp)
        .get("/api/v1/auth/oidc/callback?code=abc&state=state123")
        .set("Cookie", "oidc_state=state123");
      assert.equal(missingRes.status, 400);
      assert.match(String(missingRes.body.error), /nonce/i);

      // Present oidc_nonce cookie but missing claim nonce -> 400 in production
      const missingClaimRes = await request(oidcApp)
        .get("/api/v1/auth/oidc/callback?code=abc&state=state123")
        .set("Cookie", ["oidc_state=state123", "oidc_nonce=nonce-abc"]);
      assert.equal(missingClaimRes.status, 400);
      assert.match(String(missingClaimRes.body.error), /nonce/i);

      // Present claim nonce but missing oidc_nonce cookie -> 400 in production
      defaultOidcService.verifyIdToken = async () => ({
        sub: "oidc-nonce-sub",
        email: "oidc-nonce@modelscript.test",
        nonce: "nonce-abc",
      });
      const missingCookieRes = await request(oidcApp)
        .get("/api/v1/auth/oidc/callback?code=abc&state=state123")
        .set("Cookie", "oidc_state=state123");
      assert.equal(missingCookieRes.status, 400);
      assert.match(String(missingCookieRes.body.error), /nonce/i);

      // 500 error sanitization on /oidc/callback
      defaultOidcService.exchangeCode = async () => {
        throw new Error("INTERNAL_IDP_SECRET_PATH: /etc/idp/key.pem");
      };
      const errRes = await request(oidcApp)
        .get("/api/v1/auth/oidc/callback?code=abc&state=state123")
        .set("Cookie", ["oidc_state=state123", "oidc_nonce=nonce-abc"]);
      assert.equal(errRes.status, 500);
      assert.equal(errRes.body.error, "OIDC authentication failed");
      assert.ok(!JSON.stringify(errRes.body).includes("INTERNAL_IDP_SECRET_PATH"));
    } finally {
      process.env["NODE_ENV"] = prevEnv;
      defaultOidcService.exchangeCode = origExchange;
      defaultOidcService.verifyIdToken = origVerify;
    }
  });

  await t.test("WS1 HIGH: collab-ws handles malformed cookie URIError and pins HS256", async () => {
    setAuthDatabase(db);
    const server = http.createServer();
    attachCollabWebSocket(server, "/ws/collab");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const prevEnv = process.env["NODE_ENV"];
    process.env["NODE_ENV"] = "production";

    try {
      // Malformed percent encoding in cookie must not crash and must return 401
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/collab`, {
          headers: { Cookie: "modelscript_token=%E0%A4%A" },
        });
        ws.on("unexpected-response", (_req, res) => {
          try {
            assert.equal(res.statusCode, 401);
            resolve();
          } catch (err) {
            reject(err);
          }
        });
        ws.on("open", () => reject(new Error("Should not open with malformed cookie")));
        ws.on("error", () => {
          // expected after unexpected-response
        });
      });

      // Unsigned alg=none token must be rejected with 401
      const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
      const payload = Buffer.from(JSON.stringify({ id: normalUser.id })).toString("base64url");
      const noneToken = `${header}.${payload}.`;
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/collab?token=${encodeURIComponent(noneToken)}`);
        ws.on("unexpected-response", (_req, res) => {
          try {
            assert.equal(res.statusCode, 401);
            resolve();
          } catch (err) {
            reject(err);
          }
        });
        ws.on("open", () => reject(new Error("Should not open with alg=none token")));
        ws.on("error", () => {
          // expected
        });
      });
    } finally {
      process.env["NODE_ENV"] = prevEnv;
      server.close();
    }
  });

  await t.test(
    "WS1 HIGH: CSRF exemptions allow authenticated sendBeacon analytics and jwt.verify pins HS256",
    async () => {
      // 1. Cookie-authenticated analytics beacons succeed without X-CSRF-Token
      const pvRes = await request(app)
        .post("/api/v1/analytics/pageview")
        .set("Cookie", [`modelscript_token=${userToken}`, "ms_csrf_token=some-csrf"])
        .send({ path: "/models/test" });
      assert.notEqual(pvRes.status, 403);

      const errRes = await request(app)
        .post("/api/v1/analytics/client-error")
        .set("Cookie", [`modelscript_token=${userToken}`, "ms_csrf_token=some-csrf"])
        .send({ message: "test error" });
      assert.notEqual(errRes.status, 403);

      // 2. HS384 token signed with JWT_SECRET is rejected on HS256-pinned endpoints
      const hs384Token = jwt.sign({ id: normalUser.id, scope: "2fa_challenge" }, JWT_SECRET, {
        algorithm: "HS384",
        expiresIn: "10m",
      });
      const twoFaRes = await request(app)
        .post("/api/v1/auth/2fa/challenge")
        .send({ tempToken: hs384Token, code: "000000" });
      assert.equal(twoFaRes.status, 401);

      const appealsRes = await request(app)
        .post("/api/v1/users/me/appeals")
        .set("Authorization", `Bearer ${hs384Token}`)
        .send({ reason: "test" });
      assert.equal(appealsRes.status, 401);
    },
  );

  await t.test("Wave 3 Track 3: expensiveReadLimiter is wired into GraphQL, SPARQL, and OG routers", async () => {
    assert.equal(typeof expensiveReadLimiter, "function");
    const limitedApp = express();
    limitedApp.use(express.json());
    limitedApp.use("/api/v1/og", ogRouter(db));
    limitedApp.use("/api/v1/libraries", graphqlRouter(db));
    limitedApp.use("/api/v1/libraries/sparql", sparqlRouter(db));

    const ogRes = await request(limitedApp).get("/api/v1/og/brand");
    assert.equal(ogRes.status, 200);
    assert.equal(ogRes.headers["ratelimit-limit"], "100000");
    assert.match(String(ogRes.headers["ratelimit-policy"]), /100000;w=60/);

    const gqlRes = await request(limitedApp)
      .post("/api/v1/libraries/NonExistentPkg/1.0.0/graphql")
      .send({ query: "{ classes { className } }" });
    assert.equal(gqlRes.status, 200);
    assert.equal(gqlRes.headers["ratelimit-limit"], "100000");
    assert.match(String(gqlRes.headers["ratelimit-policy"]), /100000;w=60/);

    const sparqlRes = await request(limitedApp).get(
      "/api/v1/libraries/sparql?library=NonExistentPkg&version=1.0.0&query=SELECT+*+WHERE+%7B+%3Fs+%3Fp+%3Fo+%7D",
    );
    assert.equal(sparqlRes.status, 200);
    assert.equal(sparqlRes.headers["ratelimit-limit"], "100000");
    assert.match(String(sparqlRes.headers["ratelimit-policy"]), /100000;w=60/);
  });
});
