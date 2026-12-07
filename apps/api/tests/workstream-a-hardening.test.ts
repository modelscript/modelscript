// SPDX-License-Identifier: AGPL-3.0-or-later

process.env["NODE_ENV"] = "test";
process.env["OIDC_ISSUER_URL"] = "https://login.microsoftonline.com/tenant/v2.0";
process.env["OIDC_CLIENT_ID"] = "test-client-id";
process.env["OIDC_CLIENT_SECRET"] = "test-client-secret";

import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";
import { createZipBuffer } from "../src/util/zip-helpers.js";

async function createZipWithFiles(files: Record<string, string | Buffer>): Promise<Buffer> {
  return createZipBuffer(
    Object.entries(files).map(([name, content]) => ({
      name,
      data: typeof content === "string" ? Buffer.from(content, "utf-8") : content,
    })),
  );
}

test("Workstream A Pre-Launch Security Hardening Suite", async (t) => {
  const [
    { createApp },
    { LibraryDatabase },
    { JWT_SECRET, SESSION_JWT_AUDIENCE, SESSION_JWT_ISSUER },
    { DistributedCounterBridge, RedisRateLimitStore },
    { defaultOidcService },
    { LibraryStorage },
    { consumeOAuthExchangeCodeAsync, issueOAuthExchangeCodeAsync, resolvePublicBaseUrl },
    { getClientIp },
    { createTestOidcToken, verifyOidcPackageAuthorization, verifyOidcToken },
    { OidcService: EeOidcService },
    { clearTotpReplayCache, generateTotpCode, generateTotpSecret, verifyTotpCodeAsync },
  ] = await Promise.all([
    import("../src/app.js"),
    import("../src/database.js"),
    import("../src/middleware/auth-middleware.js"),
    import("../src/middleware/redis-store.js"),
    import("../src/services/oidc.js"),
    import("../src/storage.js"),
    import("../src/routes/auth/auth-helpers.js"),
    import("../src/util/client-ip.js"),
    import("../src/util/oidc-verifier.js"),
    import("../../../ee/src/auth/oidc.js"),
    import("../src/util/totp.js"),
  ]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-a-hardening-"));
  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  const storage = new LibraryStorage(path.join(tmpDir, "storage"));
  const app = createApp({ database: db, storage, enableWorkers: false });

  t.after(() => {
    try {
      db.db.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test("1. OIDC verifier requires exp claim and blocks unlinked owner/scope takeover", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const payloadNoExp = Buffer.from(
      JSON.stringify({
        iss: "https://token.actions.githubusercontent.com",
        sub: "repo:victim/repo:ref:refs/heads/main",
        aud: "modelscript-registry",
        repository: "victim/repo",
      }),
    ).toString("base64url");
    const missingExpResult = await verifyOidcToken(`${header}.${payloadNoExp}.sig`);
    assert.strictEqual(missingExpResult.valid, false);
    assert.match(missingExpResult.error || "", /missing 'exp'/i);

    // Existing admin user 'claimed_admin' must NOT be impersonated via repoOwner username fallback
    const adminUser = db.createUser("claimed_admin", "claimed_admin@example.com", "hash", {
      accountType: "admin",
      emailVerified: true,
    });
    const token = createTestOidcToken({
      issuer: "https://token.actions.githubusercontent.com",
      repository: "claimed_admin/evil-pkg",
      repositoryOwner: "claimed_admin",
    });
    const verified = await verifyOidcToken(token);
    assert.strictEqual(verified.valid, true);

    const authCheck = verifyOidcPackageAuthorization(verified.attestation!, "@claimed_admin/evil-pkg", db);
    assert.strictEqual(authCheck.authorized, false);

    // Publish endpoint must also reject with 403 (not elevate via getOrCreateCiBotUser admin lookup)
    const zipBuf = await createZipWithFiles({
      "package.json": JSON.stringify({ name: "@claimed_admin/evil-pkg", version: "1.0.0" }),
      "package.mo": "package evil end evil;",
    });
    const pubRes = await request(app)
      .post("/api/v1/libraries/@claimed_admin/evil-pkg/1.0.0")
      .set("X-Package-OIDC-Token", token)
      .attach("file", zipBuf, "evil.zip");
    assert.strictEqual(pubRes.status, 403);

    // Linking under WRONG provider (gitlab instead of github) does not authorize GitHub OIDC
    db.linkRepo(adminUser.id, "gitlab", "gl-1", "claimed_admin/linked-pkg");
    const wrongProviderToken = createTestOidcToken({
      issuer: "https://token.actions.githubusercontent.com",
      repository: "claimed_admin/linked-pkg",
      repositoryOwner: "claimed_admin",
    });
    const verifiedWrongProv = await verifyOidcToken(wrongProviderToken);
    assert.strictEqual(
      verifyOidcPackageAuthorization(verifiedWrongProv.attestation!, "@claimed_admin/linked-pkg", db).authorized,
      false,
    );

    // Linking under MATCHING provider (github) authorizes publish
    db.linkRepo(adminUser.id, "github", "gh-1", "claimed_admin/linked-pkg");
    assert.strictEqual(
      verifyOidcPackageAuthorization(verifiedWrongProv.attestation!, "@claimed_admin/linked-pkg", db).authorized,
      true,
    );

    // Claimed org scope also blocks unlinked bootstrap
    db.createOrganization({ slug: "claimed_org", name: "Claimed Org", createdBy: adminUser.id });
    const orgToken = createTestOidcToken({
      issuer: "https://token.actions.githubusercontent.com",
      repository: "claimed_org/org-pkg",
      repositoryOwner: "claimed_org",
    });
    const verifiedOrg = await verifyOidcToken(orgToken);
    assert.strictEqual(
      verifyOidcPackageAuthorization(verifiedOrg.attestation!, "@claimed_org/org-pkg", db).authorized,
      false,
    );
  });

  await t.test("2. getClientIp never falls back to spoofed req.ip when peer is untrusted or TRUST_PROXY=false", () => {
    const prevEnv = process.env["NODE_ENV"];
    const prevTrust = process.env["TRUST_PROXY"];
    try {
      process.env["NODE_ENV"] = "production";
      process.env["TRUST_PROXY"] = "false";
      const spoofedReq = {
        headers: { "x-forwarded-for": "1.2.3.4" },
        ip: "1.2.3.4",
        socket: { remoteAddress: "198.51.100.10" },
      } as never;
      assert.strictEqual(getClientIp(spoofedReq), "198.51.100.10");

      process.env["TRUST_PROXY"] = "true";
      const untrustedPeerReq = {
        headers: { "x-forwarded-for": "1.2.3.4" },
        ip: "1.2.3.4",
        socket: { remoteAddress: "203.0.113.99" },
      } as never;
      assert.strictEqual(getClientIp(untrustedPeerReq), "203.0.113.99");
    } finally {
      process.env["NODE_ENV"] = prevEnv;
      if (prevTrust === undefined) delete process.env["TRUST_PROXY"];
      else process.env["TRUST_PROXY"] = prevTrust;
    }
  });

  await t.test("3. resolvePublicBaseUrl rejects untrusted forwarded headers and unset PUBLIC_URL in production", () => {
    const prevEnv = process.env["NODE_ENV"];
    const prevPublicUrl = process.env["PUBLIC_URL"];
    try {
      delete process.env["PUBLIC_URL"];
      process.env["NODE_ENV"] = "production";
      assert.throws(
        () =>
          resolvePublicBaseUrl({
            headers: { "x-forwarded-host": "evil.example.com" },
            protocol: "https",
            get: () => "evil.example.com",
            socket: { remoteAddress: "127.0.0.1" },
          } as never),
        /PUBLIC_URL/,
      );

      process.env["NODE_ENV"] = "development";
      // Untrusted peer IP cannot spoof X-Forwarded-Host
      const resolvedUntrusted = resolvePublicBaseUrl({
        headers: { "x-forwarded-host": "attacker.evil", "x-forwarded-proto": "https" },
        protocol: "http",
        get: (h: string) => (h.toLowerCase() === "host" ? "app.internal:3000" : undefined),
        socket: { remoteAddress: "198.51.100.55" },
      } as never);
      assert.strictEqual(resolvedUntrusted, "http://app.internal:3000");

      // Malformed Host header throws
      assert.throws(
        () =>
          resolvePublicBaseUrl({
            headers: {},
            protocol: "http",
            get: () => 'evil.com"><script>',
            socket: { remoteAddress: "127.0.0.1" },
          } as never),
        /Host/,
      );
    } finally {
      process.env["NODE_ENV"] = prevEnv;
      if (prevPublicUrl === undefined) delete process.env["PUBLIC_URL"];
      else process.env["PUBLIC_URL"] = prevPublicUrl;
    }
  });

  await t.test("4. Setup wizard enforces mutex/transaction, 72-byte cap, and MSX_SETUP_TOKEN", async () => {
    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-a-setup-"));
    const freshDb = new LibraryDatabase(path.join(freshDir, "db"));
    const freshStorage = new LibraryStorage(path.join(freshDir, "storage"));
    const freshApp = createApp({ database: freshDb, storage: freshStorage, enableWorkers: false });
    const prevSetupToken = process.env["MSX_SETUP_TOKEN"];

    try {
      process.env["MSX_SETUP_TOKEN"] = "super-secret-setup-token-123";

      // Missing setup token -> 403
      const missingTok = await request(freshApp)
        .post("/api/v1/setup/complete")
        .send({
          admin: { username: "admin1", email: "admin1@test.local", password: "ValidPassword123!" },
        });
      assert.strictEqual(missingTok.status, 403);
      assert.strictEqual(missingTok.body.code, "SETUP_TOKEN_INVALID");

      // > 72 byte password -> 400
      const longPw = await request(freshApp)
        .post("/api/v1/setup/complete")
        .set("x-setup-token", "super-secret-setup-token-123")
        .send({
          admin: { username: "admin1", email: "admin1@test.local", password: "a".repeat(73) },
        });
      assert.strictEqual(longPw.status, 400);

      // Concurrent race: only 1 succeeds with 201, the other gets 403
      const [resA, resB] = await Promise.all([
        request(freshApp)
          .post("/api/v1/setup/complete")
          .set("x-setup-token", "super-secret-setup-token-123")
          .send({
            admin: { username: "founder_a", email: "fa@test.local", password: "ValidPassword123!" },
            createInitialBackup: false,
          }),
        request(freshApp)
          .post("/api/v1/setup/complete")
          .set("x-setup-token", "super-secret-setup-token-123")
          .send({
            admin: { username: "founder_b", email: "fb@test.local", password: "ValidPassword123!" },
            createInitialBackup: false,
          }),
      ]);
      const statuses = [resA.status, resB.status].sort();
      assert.deepStrictEqual(statuses, [201, 403]);
      const adminRows = freshDb.db.prepare("SELECT id FROM users WHERE account_type = 'admin'").all();
      assert.strictEqual(adminRows.length, 1);
    } finally {
      if (prevSetupToken === undefined) delete process.env["MSX_SETUP_TOKEN"];
      else process.env["MSX_SETUP_TOKEN"] = prevSetupToken;
      freshDb.db.close();
      fs.rmSync(freshDir, { recursive: true, force: true });
    }
  });

  await t.test(
    "5 & 7. JWT purpose/iss/aud validation, sudo rejection in requireAuth, and fail-closed NODE_ENV guards",
    async () => {
      const adminUser = db.createUser("ws_admin", "ws_admin@test.local", await bcrypt.hash("AdminPass123!", 4), {
        accountType: "admin",
        emailVerified: true,
      });

      // Sudo token cannot access requireAuth endpoints
      const sudoRes = await request(app)
        .post("/api/v1/admin/sudo/verify")
        .set(
          "Authorization",
          `Bearer ${jwt.sign({ id: adminUser.id, username: adminUser.username, email: adminUser.email }, JWT_SECRET)}`,
        )
        .send({ password: "AdminPass123!" })
        .expect(200);
      const sudoToken = sudoRes.body.sudoToken as string;
      const sudoAsAuthRes = await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${sudoToken}`);
      assert.strictEqual(sudoAsAuthRes.status, 401);

      // Wrong purpose / iss / aud are rejected
      const wrongPurpose = jwt.sign({ id: adminUser.id, purpose: "oauth_state" }, JWT_SECRET, {
        issuer: SESSION_JWT_ISSUER,
        audience: SESSION_JWT_AUDIENCE,
      });
      await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${wrongPurpose}`).expect(401);

      const wrongIss = jwt.sign({ id: adminUser.id, purpose: "session" }, JWT_SECRET, {
        issuer: "evil-issuer",
        audience: SESSION_JWT_AUDIENCE,
      });
      await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${wrongIss}`).expect(401);

      // Login issues session JWT with purpose/iss/aud
      const loginRes = await request(app)
        .post("/api/v1/auth/login")
        .send({ email: "ws_admin@test.local", password: "AdminPass123!" })
        .expect(200);
      const decodedSession = jwt.decode(loginRes.body.token) as Record<string, unknown>;
      assert.strictEqual(decodedSession["purpose"], "session");
      assert.strictEqual(decodedSession["iss"], SESSION_JWT_ISSUER);
      assert.strictEqual(decodedSession["aud"], SESSION_JWT_AUDIENCE);

      // Backup prune / upgrade / bundle import enforce verifyAdminSudo when NODE_ENV=staging
      db.setFeatureFlag("user_signup", true, "admin,beta_tester,user,guest", 100);
      const prevEnv = process.env["NODE_ENV"];
      try {
        process.env["NODE_ENV"] = "staging";
        await request(app)
          .post("/api/v1/admin/backups/prune")
          .set("Authorization", `Bearer ${loginRes.body.token}`)
          .send({ keepLatest: 5 })
          .expect(403);

        await request(app)
          .post("/api/v1/admin/db/upgrade")
          .set("Authorization", `Bearer ${loginRes.body.token}`)
          .send({ dryRun: true })
          .expect(403);

        await request(app)
          .post("/api/v1/admin/bundle/import")
          .set("Authorization", `Bearer ${loginRes.body.token}`)
          .send({})
          .expect(403);

        // Register in staging must NOT echo verificationToken
        const regStaging = await request(app).post("/api/v1/auth/register").send({
          username: "staging_user",
          email: "staging_user@example.org",
          password: "StagingPassword123!",
          acceptTerms: true,
          captchaToken: "mock",
        });
        assert.strictEqual(regStaging.status, 201);
        assert.strictEqual(regStaging.body.verificationToken, undefined);
      } finally {
        process.env["NODE_ENV"] = prevEnv;
      }
    },
  );

  await t.test(
    "6. DistributedCounterBridge.getAsync reads Redis counts and RedisRateLimitStore warns on fallback",
    async () => {
      const fakeRedisClient = {
        async sendCommand(args: string[]): Promise<unknown> {
          if (args[0] === "GET") return "9";
          if (args[0] === "PTTL") return 30_000;
          throw new Error("Simulated Redis failure");
        },
        disconnect() {},
      };
      const bridge = new DistributedCounterBridge({
        prefix: "rl:test:",
        windowMs: 60_000,
        client: fakeRedisClient as never,
      });
      const rec = await bridge.getAsync("10.0.0.1");
      assert.ok(rec);
      assert.strictEqual(rec.count, 9);
      bridge.shutdown();

      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (msg?: unknown) => {
        warnings.push(String(msg));
      };
      try {
        const failingClient = {
          async sendCommand(): Promise<unknown> {
            throw new Error("ECONNREFUSED");
          },
          disconnect() {},
        };
        const store = new RedisRateLimitStore({ prefix: "rl:warn:", client: failingClient as never });
        await store.increment("1.2.3.4");
        store.shutdown();
        assert.ok(warnings.some((w) => w.includes('"event":"redis_fallback"')));
      } finally {
        console.warn = origWarn;
      }
    },
  );

  await t.test(
    "8. CSRF HMAC binding, Origin/Sec-Fetch-Site checks, OIDC jti replay, email_verified, and OAuth hardening",
    async () => {
      const user = db.createUser("csrf_hmac_user", "csrf_hmac@test.local", await bcrypt.hash("Pass123456!", 4), {
        emailVerified: true,
      });
      const loginRes = await request(app)
        .post("/api/v1/auth/login")
        .send({ email: "csrf_hmac@test.local", password: "Pass123456!" })
        .expect(200);
      const setCookies = Array.isArray(loginRes.headers["set-cookie"])
        ? loginRes.headers["set-cookie"]
        : [String(loginRes.headers["set-cookie"] || "")];
      const sessionCookie = setCookies
        .find((c) => c.startsWith("modelscript_token="))!
        .split(";")[0]!
        .split("=")[1]!;
      const csrfCookie = decodeURIComponent(
        setCookies
          .find((c) => c.startsWith("ms_csrf_token="))!
          .split(";")[0]!
          .split("=")[1]!,
      );

      // Forged/unbound CSRF cookie matching header must be rejected
      await request(app)
        .post("/api/v1/auth/2fa/setup")
        .set("Cookie", [`modelscript_token=${sessionCookie}`, "ms_csrf_token=attacker-forged-token"])
        .set("X-CSRF-Token", "attacker-forged-token")
        .expect(403);

      // Sec-Fetch-Site: cross-site rejected even with valid HMAC CSRF token
      await request(app)
        .post("/api/v1/auth/2fa/setup")
        .set("Cookie", [`modelscript_token=${sessionCookie}`, `ms_csrf_token=${csrfCookie}`])
        .set("X-CSRF-Token", csrfCookie)
        .set("Sec-Fetch-Site", "cross-site")
        .expect(403);

      // Mismatched Origin rejected
      await request(app)
        .post("/api/v1/auth/2fa/setup")
        .set("Cookie", [`modelscript_token=${sessionCookie}`, `ms_csrf_token=${csrfCookie}`])
        .set("X-CSRF-Token", csrfCookie)
        .set("Origin", "https://evil.attacker.example")
        .expect(403);

      // Malformed percent-encoded state does not crash /callback/:provider
      const badStateRes = await request(app).get("/api/v1/auth/callback/github?code=abc&state=%E0%A4%A");
      assert.strictEqual(badStateRes.status, 302);
      assert.ok((badStateRes.headers["location"] || "").includes("InvalidState"));

      // PKCE S256 emitted on /oidc/login
      const oidcLoginRes = await request(app).get("/api/v1/auth/oidc/login");
      assert.strictEqual(oidcLoginRes.status, 302);
      assert.ok((oidcLoginRes.headers["location"] || "").includes("code_challenge_method=S256"));
      assert.ok((oidcLoginRes.headers["location"] || "").includes("code_challenge="));

      // Query-string ?token= on GET /link/:provider is ignored outside NODE_ENV === 'test'
      const prevEnvLink = process.env["NODE_ENV"];
      const prevPubLink = process.env["PUBLIC_URL"];
      try {
        process.env["NODE_ENV"] = "staging";
        process.env["PUBLIC_URL"] = "https://hub.example.org";
        const linkQueryRes = await request(app).get(
          `/api/v1/auth/link/github?token=${encodeURIComponent(loginRes.body.token)}`,
        );
        assert.strictEqual(linkQueryRes.status, 302);
        assert.ok((linkQueryRes.headers["location"] || "").includes("MissingToken"));
      } finally {
        process.env["NODE_ENV"] = prevEnvLink;
        if (prevPubLink === undefined) delete process.env["PUBLIC_URL"];
        else process.env["PUBLIC_URL"] = prevPubLink;
      }

      // OIDC jti replay protection on /api/v1/auth/oidc/token
      const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const prevIssuer = process.env["OIDC_ISSUER_URL"];
      const prevClient = process.env["OIDC_CLIENT_ID"];
      process.env["OIDC_ISSUER_URL"] = "https://login.microsoftonline.com/tenant/v2.0";
      process.env["OIDC_CLIENT_ID"] = "test-client-id";
      defaultOidcService.registerStaticSigningKey("replay-kid", publicKey);
      try {
        const idTok = jwt.sign(
          {
            sub: "replay-sub-1",
            email: "replay@corporate.aerospace.com",
            jti: `unique-jti-${Date.now()}`,
          },
          privateKey,
          {
            algorithm: "RS256",
            keyid: "replay-kid",
            issuer: "https://login.microsoftonline.com/tenant/v2.0",
            audience: "test-client-id",
            expiresIn: "5m",
          },
        );
        await request(app).post("/api/v1/auth/oidc/token").send({ idToken: idTok }).expect(200);
        const replayRes = await request(app).post("/api/v1/auth/oidc/token").send({ idToken: idTok });
        assert.strictEqual(replayRes.status, 401);
        assert.match(replayRes.body.error, /replay/i);
      } finally {
        if (prevIssuer === undefined) delete process.env["OIDC_ISSUER_URL"];
        else process.env["OIDC_ISSUER_URL"] = prevIssuer;
        if (prevClient === undefined) delete process.env["OIDC_CLIENT_ID"];
        else process.env["OIDC_CLIENT_ID"] = prevClient;
      }

      // EE OIDC handleOidcLogin rejects auto-link when email_verified is omitted (undefined)
      const eeOidc = new EeOidcService({
        issuerUrl: "https://idp.example.com",
        clientId: "cid",
        clientSecret: "csec",
      });
      await assert.rejects(
        () =>
          eeOidc.handleOidcLogin(db, {
            sub: "unverified-omitted-sub",
            email: user.email,
          }),
        /not verified/i,
      );
    },
  );

  await t.test(
    "9. Redis-backed TOTP replay cache, Redis OAuth exchange codes, and cookie-only X-Auth-Transport",
    async () => {
      const sharedRedisData = new Map<string, string>();
      const createMockRedis = () =>
        ({
          isConnected: () => true,
          async sendCommand(args: string[]): Promise<unknown> {
            const cmd = String(args[0] || "").toUpperCase();
            if (cmd === "SET") {
              sharedRedisData.set(args[1]!, args[2]!);
              return "OK";
            }
            if (cmd === "EVAL") {
              const lua = args[1]!;
              const key = args[3]!;
              if (lua.includes("totp:replay") || lua.includes("tonumber(ARGV[1]) <= prev")) {
                const prev = sharedRedisData.get(key);
                const nextStep = Number(args[4]);
                if (prev !== undefined && nextStep <= Number(prev)) {
                  return 0;
                }
                sharedRedisData.set(key, String(nextStep));
                return 1;
              }
              const val = sharedRedisData.get(key) ?? null;
              if (val !== null) {
                sharedRedisData.delete(key);
              }
              return val;
            }
            return null;
          },
        }) as unknown as InstanceType<typeof import("../src/middleware/redis-store.js").MinimalRedisClient>;

      // Cross-replica TOTP replay prevention via Redis
      clearTotpReplayCache();
      const secret = generateTotpSecret();
      const nowMs = 1_700_000_000_000;
      const code = generateTotpCode(secret, nowMs);
      const replicaARedis = createMockRedis();
      const replicaBRedis = createMockRedis();

      const firstOk = await verifyTotpCodeAsync(secret, code, {
        windowSteps: 1,
        timestampMs: nowMs,
        preventReplay: true,
        redisClient: replicaARedis,
      });
      assert.strictEqual(firstOk, true);

      // Clear process-local cache to simulate Replica B handling the replay
      clearTotpReplayCache();
      const replayOnB = await verifyTotpCodeAsync(secret, code, {
        windowSteps: 1,
        timestampMs: nowMs,
        preventReplay: true,
        redisClient: replicaBRedis,
      });
      assert.strictEqual(replayOnB, false);

      // Cross-replica OAuth exchange code: issued on Replica A, consumed on Replica B, replay rejected on Replica A
      const exCode = await issueOAuthExchangeCodeAsync({ token: "jwt-cross-replica-1" }, replicaARedis);
      const consumedOnB = await consumeOAuthExchangeCodeAsync(exCode, replicaBRedis);
      assert.strictEqual(consumedOnB?.token, "jwt-cross-replica-1");
      const replayOnA = await consumeOAuthExchangeCodeAsync(exCode, replicaARedis);
      assert.strictEqual(replayOnA, undefined);

      // Cookie-only SPA transport omits JWT from JSON body while setting HttpOnly cookie
      const pwHash = await bcrypt.hash("CookieOnlyPass123!", 4);
      db.createUser("cookie_only_user", "cookieonly@example.com", pwHash, { emailVerified: true });

      const cookieOnlyRes = await request(app)
        .post("/api/v1/auth/login")
        .set("X-Auth-Transport", "cookie")
        .send({ email: "cookieonly@example.com", password: "CookieOnlyPass123!" })
        .expect(200);
      assert.strictEqual(cookieOnlyRes.body.token, undefined);
      assert.ok(cookieOnlyRes.body.user?.username === "cookie_only_user");
      const setCookieHeader = Array.isArray(cookieOnlyRes.headers["set-cookie"])
        ? cookieOnlyRes.headers["set-cookie"].join(";")
        : String(cookieOnlyRes.headers["set-cookie"] || "");
      assert.ok(setCookieHeader.includes("modelscript_token="));
      assert.ok(setCookieHeader.includes("HttpOnly"));

      // Standard CLI/API clients without X-Auth-Transport still receive JSON token
      const cliRes = await request(app)
        .post("/api/v1/auth/login")
        .send({ email: "cookieonly@example.com", password: "CookieOnlyPass123!" })
        .expect(200);
      assert.ok(typeof cliRes.body.token === "string" && cliRes.body.token.length > 20);
    },
  );
});
