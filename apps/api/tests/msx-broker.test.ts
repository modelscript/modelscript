// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { signSessionJwtAsync, verifySessionJwtAsync } from "../src/auth/jwt.js";
import {
  brokerCall,
  brokerExchangeOAuthCode,
  brokerGetInstancePublicKey,
  brokerHealth,
  brokerMintWorkflowOidcToken,
  brokerSendMail,
  brokerSignOutboundWebhook,
  brokerSignSessionJwt,
  brokerSignSnapshotManifest,
  brokerVerifySessionJwt,
  brokerVerifyWebhookHmac,
} from "../src/broker/client.js";
import { startBrokerServer } from "../src/broker/server.js";
import { LibraryDatabase } from "../src/database.js";
import { LibraryStorage } from "../src/storage.js";
import {
  verifyOutboundWebhookEd25519,
  verifySnapshotManifest,
  verifyWorkflowOidcToken,
} from "../src/util/commons-identity.js";

test("msx-broker IPC daemon: signing, JWTs, HMAC webhooks, outbound OAuth & mail", async (t) => {
  const envKeys = [
    "MSX_BROKER_SOCKET",
    "MSX_MASTER_KEY",
    "JWT_SECRET",
    "MSX_PUBLIC_URL",
    "GITHUB_CLIENT_ID",
    "GITHUB_CLIENT_SECRET",
    "GITLAB_CLIENT_ID",
    "GITLAB_CLIENT_SECRET",
    "GITLAB_URL",
    "GITHUB_SPONSORS_WEBHOOK_SECRET",
    "SPACE_WEBHOOK_SECRET",
    "JIRA_WEBHOOK_SECRET",
    "RESEND_API_KEY",
    "SENDGRID_API_KEY",
    "EMAIL_FROM",
    "EMAIL_DRIVER",
  ] as const;

  const savedEnv = new Map<string, string | undefined>();
  for (const key of envKeys) {
    savedEnv.set(key, process.env[key]);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-broker-test-"));
  const sockPath = path.join(tmpDir, "broker.sock");
  const dbDir = path.join(tmpDir, "db");
  const storageDir = path.join(tmpDir, "storage");
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(storageDir, { recursive: true });

  process.env["MSX_BROKER_SOCKET"] = sockPath;
  process.env["MSX_MASTER_KEY"] = "broker-test-master-key-32-chars-min!!";
  process.env["JWT_SECRET"] = "broker-test-jwt-secret-at-least-32-chars!!";
  process.env["MSX_PUBLIC_URL"] = "https://commons.broker.test";
  process.env["GITHUB_CLIENT_ID"] = "gh-client-123";
  process.env["GITHUB_CLIENT_SECRET"] = "gh-secret-topsecret";
  process.env["GITLAB_CLIENT_ID"] = "gl-client-456";
  process.env["GITLAB_CLIENT_SECRET"] = "gl-secret-topsecret";
  process.env["GITLAB_URL"] = "https://gitlab.example.com";
  process.env["GITHUB_SPONSORS_WEBHOOK_SECRET"] = "sponsors-hmac-secret";
  process.env["SPACE_WEBHOOK_SECRET"] = "space-webhook-token-secret";
  process.env["JIRA_WEBHOOK_SECRET"] = "jira-webhook-token-secret";
  process.env["RESEND_API_KEY"] = "re_test_key_123";
  process.env["SENDGRID_API_KEY"] = "SG.test_key_456";
  process.env["EMAIL_FROM"] = "commons@broker.test";

  const broker = await startBrokerServer(sockPath);
  const db = new LibraryDatabase(dbDir);
  const storage = new LibraryStorage(storageDir);
  const app = createApp({ database: db, storage });

  t.after(async () => {
    try {
      db.close();
    } catch {
      // ignore
    }
    try {
      await broker.close();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    for (const [key, val] of savedEnv.entries()) {
      if (val !== undefined) process.env[key] = val;
      else Reflect.deleteProperty(process.env, key);
    }
  });

  await t.test("1. brokerHealth returns policy, capabilities, and config flags without secret values", async () => {
    const health = await brokerHealth();
    assert.equal(health.ok, true);
    assert.equal(health.cryptoPolicy, "integrity-and-authentication-only");
    assert.ok(Array.isArray(health.capabilities));
    assert.ok(health.capabilities.includes("signSessionJwt"));
    assert.ok(health.capabilities.includes("exchangeOAuthCode"));
    assert.ok(health.capabilities.includes("sendMail"));
    assert.equal(health.mailConfigured.resend, true);
    assert.equal(health.mailConfigured.sendgrid, true);
    assert.equal(health.oauthConfigured.github, true);
    assert.equal(health.oauthConfigured.gitlab, true);

    const serialized = JSON.stringify(health);
    assert.equal(serialized.includes("broker-test-master-key"), false);
    assert.equal(serialized.includes("broker-test-jwt-secret"), false);
    assert.equal(serialized.includes("gh-secret-topsecret"), false);
    assert.equal(serialized.includes("re_test_key_123"), false);
  });

  await t.test("2. JWKS and public-db PEM endpoints serve broker-derived Ed25519 key", async () => {
    const keyInfo = await brokerGetInstancePublicKey();
    assert.ok(keyInfo.publicKeyPem.includes("BEGIN PUBLIC KEY"));
    assert.equal(keyInfo.jwk.kty, "OKP");
    assert.equal(keyInfo.jwk.crv, "Ed25519");

    const jwksRes = await request(app).get("/.well-known/jwks.json").expect(200);
    assert.deepEqual(jwksRes.body.keys, [keyInfo.jwk]);

    const pemRes = await request(app).get("/api/v1/public-db/public-key.pem").expect(200);
    assert.equal(pemRes.text.trim(), keyInfo.publicKeyPem.trim());
  });

  await t.test("3. Snapshot manifest signing via broker verifies and rejects path traversal", async () => {
    const sha256 = crypto.createHash("sha256").update("snapshot-bytes").digest("hex");
    const manifest = await brokerSignSnapshotManifest(
      "modelscript-public-2026-12-06.db.gz",
      sha256,
      "2026-12-06T00:00:00.000Z",
    );
    const { publicKeyPem } = await brokerGetInstancePublicKey();
    assert.equal(verifySnapshotManifest(manifest, publicKeyPem), true);

    await assert.rejects(
      () => brokerSignSnapshotManifest("../evil.db.gz", sha256, "2026-12-06T00:00:00.000Z"),
      /Invalid snapshot fileName/i,
    );
  });

  await t.test("4. Outbound webhook Ed25519 signing and OIDC token minting verify against broker JWK", async () => {
    const rawBody = JSON.stringify({ event: "space.release", tag: "v1.0.0" });
    const headers = await brokerSignOutboundWebhook(rawBody);
    const { publicKeyPem, jwk } = await brokerGetInstancePublicKey();
    assert.equal(headers["X-ModelScript-Key-Id"], jwk.kid);
    assert.equal(
      verifyOutboundWebhookEd25519(
        rawBody,
        headers["X-ModelScript-Signature-Ed25519"],
        headers["X-ModelScript-Signature-Timestamp"],
        publicKeyPem,
      ),
      true,
    );

    const oidcToken = await brokerMintWorkflowOidcToken({
      issuer: "https://commons.broker.test",
      audience: "https://registry.example",
      subject: "org/repo:refs/heads/main",
      ref: "refs/heads/main",
      ttlSeconds: 300,
    });
    const decoded = verifyWorkflowOidcToken(oidcToken, "https://registry.example", publicKeyPem);
    assert.ok(decoded);
    assert.equal(decoded.iss, "https://commons.broker.test");
    assert.equal(decoded.sub, "org/repo:refs/heads/main");

    await assert.rejects(
      () =>
        brokerMintWorkflowOidcToken({
          issuer: "https://commons.broker.test",
          audience: "https://registry.example",
          subject: "org/repo:refs/heads/main",
          ref: "refs/heads/main",
          ttlSeconds: 901,
        }),
      /900/,
    );
  });

  await t.test("5. Session JWT sign/verify over broker IPC and requireAuth integration", async () => {
    const regRes = await request(app)
      .post("/api/v1/auth/register")
      .send({
        username: "broker_user",
        email: "broker_user@example.com",
        password: "BrokerPassword123!",
        acceptTerms: true,
        captchaToken: "mock-token",
      })
      .expect(201);

    const token = regRes.body.token as string;
    const verifiedDirect = await brokerVerifySessionJwt(token);
    assert.equal(verifiedDirect.valid, true);
    assert.equal(verifiedDirect.payload?.["username"], "broker_user");

    const signedViaHelper = await signSessionJwtAsync(
      { id: Number(regRes.body.user.id), username: "broker_user", email: "broker_user@example.com" },
      "1h",
    );
    const verifiedViaHelper = await verifySessionJwtAsync(signedViaHelper);
    assert.equal(verifiedViaHelper?.username, "broker_user");

    const tampered = `${signedViaHelper.slice(0, -4)}AAAA`;
    const verifiedTampered = await brokerVerifySessionJwt(tampered);
    assert.equal(verifiedTampered.valid, false);

    const meRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${signedViaHelper}`)
      .expect(200);
    assert.equal(meRes.body.user.username, "broker_user");

    // Sign directly with brokerSignSessionJwt as well
    const brokerToken = await brokerSignSessionJwt(
      { id: Number(regRes.body.user.id), username: "broker_user", email: "broker_user@example.com" },
      "15m",
    );
    const meRes2 = await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${brokerToken}`).expect(200);
    assert.equal(meRes2.body.user.username, "broker_user");
  });

  await t.test("6. Webhook HMAC/token verification returns boolean without exposing secrets", async () => {
    const body = JSON.stringify({ action: "created" });
    const sig = `sha256=${crypto.createHmac("sha256", "sponsors-hmac-secret").update(body, "utf8").digest("hex")}`;

    assert.equal(await brokerVerifyWebhookHmac({ provider: "github_sponsors", rawBody: body, signature: sig }), true);
    assert.equal(
      await brokerVerifyWebhookHmac({
        provider: "github_sponsors",
        rawBody: body,
        signature: "sha256=0000000000000000000000000000000000000000000000000000000000000000",
      }),
      false,
    );

    assert.equal(await brokerVerifyWebhookHmac({ provider: "space", token: "space-webhook-token-secret" }), true);
    assert.equal(await brokerVerifyWebhookHmac({ provider: "space", token: "wrong-token" }), false);

    assert.equal(await brokerVerifyWebhookHmac({ provider: "jira", token: "jira-webhook-token-secret" }), true);
    assert.equal(await brokerVerifyWebhookHmac({ provider: "jira", token: "wrong-token" }), false);
  });

  await t.test(
    "7. Outbound OAuth code exchange and mail delivery run via broker without leaking credentials",
    async () => {
      const originalFetch = globalThis.fetch;
      const recordedCalls: Array<{ url: string; init?: RequestInit }> = [];

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        recordedCalls.push({ url, init });

        if (url.includes("github.com/login/oauth/access_token")) {
          return new Response(
            JSON.stringify({ access_token: "gho_mock_token", token_type: "bearer", scope: "read:user" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("gitlab.example.com/oauth/token")) {
          return new Response(
            JSON.stringify({ access_token: "gl_mock_token", refresh_token: "gl_mock_refresh", token_type: "Bearer" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("api.resend.com/emails")) {
          return new Response(JSON.stringify({ id: "email_resend_123" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("api.sendgrid.com/v3/mail/send")) {
          return new Response(null, { status: 202 });
        }
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch;

      try {
        const gh = await brokerExchangeOAuthCode({
          provider: "github",
          code: "gh-auth-code",
          redirectUri: "https://commons.broker.test/oauth/callback",
        });
        assert.equal(gh.accessToken, "gho_mock_token");
        assert.equal(gh.refreshToken, null);
        const ghBody = JSON.parse(String(recordedCalls[0]?.init?.body ?? "{}")) as Record<string, unknown>;
        assert.equal(ghBody["client_secret"], "gh-secret-topsecret");

        const gl = await brokerExchangeOAuthCode({
          provider: "gitlab",
          code: "gl-auth-code",
          redirectUri: "https://commons.broker.test/oauth/gitlab/callback",
          gitlabBaseUrl: "https://gitlab.example.com",
          codeVerifier: "pkce-verifier",
        });
        assert.equal(gl.accessToken, "gl_mock_token");
        assert.equal(gl.refreshToken, "gl_mock_refresh");
        const glBody = JSON.parse(String(recordedCalls[1]?.init?.body ?? "{}")) as Record<string, unknown>;
        assert.equal(glBody["client_secret"], "gl-secret-topsecret");

        const resendRes = await brokerSendMail({
          to: "user@example.com",
          subject: "Broker Resend Test",
          text: "Hello from msx-broker",
          driver: "resend",
        });
        assert.equal(resendRes.success, true);
        assert.equal(resendRes.driver, "resend");

        const sgRes = await brokerSendMail({
          to: "user@example.com",
          subject: "Broker SendGrid Test",
          text: "Hello from SendGrid via msx-broker",
          driver: "sendgrid",
        });
        assert.equal(sgRes.success, true);
        assert.equal(sgRes.driver, "sendgrid");
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  await t.test("8. Unknown op returns an error cleanly without crashing the daemon", async () => {
    await assert.rejects(() => brokerCall("nonExistentOp", { foo: "bar" }), /Unknown broker operation/i);
    const healthAfter = await brokerHealth();
    assert.equal(healthAfter.ok, true);
  });
});
