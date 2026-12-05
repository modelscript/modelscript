// SPDX-License-Identifier: AGPL-3.0-or-later

process.env["NODE_ENV"] = "test";

import bcrypt from "bcryptjs";
import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

import { LibraryDatabase } from "../src/database.js";
import {
  JWT_SECRET,
  SESSION_JWT_AUDIENCE,
  SESSION_JWT_ISSUER,
  SESSION_JWT_PURPOSE,
  isWeakSecret,
  setAuthDatabase,
  signSessionJwt,
  verifySessionJwt,
} from "../src/middleware/auth-middleware.js";
import type { MinimalRedisClient } from "../src/middleware/redis-store.js";
import { consumePkceVerifierAsync, issuePkceChallengeAsync } from "../src/routes/auth/auth-helpers.js";
import { createCredentialsAndSessionRouter } from "../src/routes/auth/credentials-and-session.js";
import { createKeysAndTokensRouter } from "../src/routes/auth/keys-and-tokens.js";
import { recordAndCheckOidcJtiReplayAsync } from "../src/routes/auth/oidc.js";
import { graphqlRouter } from "../src/routes/graphql.js";
import { mcpRouter } from "../src/routes/mcp.js";
import { npmAuthRouter } from "../src/routes/npm-auth.js";
import { rdfRouter } from "../src/routes/rdf.js";
import { sparqlRouter } from "../src/routes/sparql.js";
import { createMeAccountAndDataRouter } from "../src/routes/users/me-account-and-data.js";
import { resolveRequestUserId } from "../src/services/hpc/quota-guard.js";
import { logger, redactSecrets, registerErrorReporter, reportError } from "../src/util/logger.js";
import { seedInitialAdmin } from "../src/util/seed-admin.js";
import { resolveSecretKeyMaterial } from "../src/util/totp.js";

function createInMemoryMockRedis(): MinimalRedisClient {
  const store = new Map<string, string>();
  return {
    sendCommand: async (args: string[]) => {
      const cmd = (args[0] || "").toUpperCase();
      if (cmd === "SET") {
        const key = args[1]!;
        const val = args[2]!;
        const hasNx = args.some((a) => a.toUpperCase() === "NX");
        if (hasNx && store.has(key)) {
          return null;
        }
        store.set(key, val);
        return "OK";
      }
      if (cmd === "EVAL") {
        const key = args[3]!;
        const v = store.get(key) ?? null;
        if (v !== null) store.delete(key);
        return v;
      }
      if (cmd === "GET") {
        return store.get(args[1]!) ?? null;
      }
      return null;
    },
  } as unknown as MinimalRedisClient;
}

test("Launch Readiness: Auth, IDOR, Secret Hygiene, MCP & Enumeration", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "launch-readiness-test-"));
  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);
  const app = express();
  app.locals["database"] = db;
  app.use(express.json());
  app.use("/api/v1/auth", createCredentialsAndSessionRouter(db));
  app.use("/api/v1/auth", createKeysAndTokensRouter(db));
  app.use("/api/v1/users", createMeAccountAndDataRouter(db));
  app.use("/api/v1", mcpRouter(db));
  app.use("/", npmAuthRouter(db));

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  const owner = db.createUser("pkg_owner", "owner@modelscript.test", await bcrypt.hash("OwnerPass123!", 10), {
    emailVerified: true,
    status: "active",
  });
  const outsider = db.createUser(
    "pkg_outsider",
    "outsider@modelscript.test",
    await bcrypt.hash("OutsiderPass123!", 10),
    {
      emailVerified: true,
      status: "active",
    },
  );
  const orgMember = db.createUser("org_member", "orgmember@modelscript.test", await bcrypt.hash("OrgPass123!", 10), {
    emailVerified: true,
    status: "active",
  });

  const ownerToken = signSessionJwt({
    id: owner.id,
    username: owner.username,
    email: owner.email,
    tokenVersion: owner.token_version ?? 1,
  });
  const outsiderToken = signSessionJwt({
    id: outsider.id,
    username: outsider.username,
    email: outsider.email,
    tokenVersion: outsider.token_version ?? 1,
  });
  const orgMemberToken = signSessionJwt({
    id: orgMember.id,
    username: orgMember.username,
    email: orgMember.email,
    tokenVersion: orgMember.token_version ?? 1,
  });

  // 1. GraphQL, SPARQL, and RDF visibility / quarantine / org IDOR
  await t.test(
    "GraphQL, SPARQL (versioned & global), and RDF enforce private space, org, and quarantine checks",
    async () => {
      const kgApp = express();
      kgApp.use(express.json());
      kgApp.use("/api/v1/libraries", graphqlRouter(db));
      kgApp.use("/api/v1/libraries", rdfRouter(db));
      kgApp.use("/api/v1/libraries/sparql", sparqlRouter(db));
      kgApp.use("/api/v1/libraries", sparqlRouter(db));
      kgApp.use("/api/v1/sparql", sparqlRouter(db));

      // Create private space + package linked via space_id
      const privSpace = db.createSpace({
        slug: "secret-propulsion",
        name: "Secret Propulsion",
        ownerType: "user",
        userId: owner.id,
        visibility: "private",
      });
      const privPkg = db.getOrCreatePackage("@pkg_owner/secret-propulsion");
      db.db.prepare("UPDATE packages SET space_id = ? WHERE id = ?").run(privSpace.id, privPkg.id);
      db.storeClassMetadata("@pkg_owner/secret-propulsion", "1.0.0", {
        className: "Thruster",
        classKind: "model",
        description: "Proprietary thruster",
        baseClasses: [],
        components: [],
      });

      // Create org internal space + package
      const org = db.createOrganization({
        slug: "aerolabs",
        name: "AeroLabs",
        createdBy: owner.id,
      });
      db.addOrganizationMember(org.id, orgMember.id, "contributor");
      const orgSpace = db.createSpace({
        slug: "internal-avionics",
        name: "Internal Avionics",
        ownerType: "organization",
        organizationId: org.id,
        visibility: "internal",
      });
      const orgPkg = db.getOrCreatePackage("@aerolabs/internal-avionics");
      db.db.prepare("UPDATE packages SET space_id = ? WHERE id = ?").run(orgSpace.id, orgPkg.id);
      db.storeClassMetadata("@aerolabs/internal-avionics", "1.0.0", {
        className: "FlightComputer",
        classKind: "model",
        description: "Internal avionics",
        baseClasses: [],
        components: [],
      });

      // Create quarantined public package (via packages.is_quarantined)
      const qPkg = db.getOrCreatePackage("QuarantinedLib");
      db.db
        .prepare("UPDATE packages SET is_quarantined = 1, quarantine_status = 'quarantined' WHERE id = ?")
        .run(qPkg.id);
      db.storeClassMetadata("QuarantinedLib", "1.0.0", {
        className: "MaliciousModel",
        classKind: "model",
        description: "Quarantined model",
        baseClasses: [],
        components: [],
      });

      // Create DMCA quarantined package (via quarantined_resources)
      db.getOrCreatePackage("DmcaQuarantinedLib");
      db.quarantineResource({
        resourceType: "package",
        resourceId: "DmcaQuarantinedLib",
        reason: "DMCA takedown",
        quarantinedBy: owner.id,
      });
      db.storeClassMetadata("DmcaQuarantinedLib", "1.0.0", {
        className: "DmcaModel",
        classKind: "model",
        description: "DMCA quarantined model",
        baseClasses: [],
        components: [],
      });

      // Create public package
      db.getOrCreatePackage("PublicOpenLib");
      db.storeClassMetadata("PublicOpenLib", "1.0.0", {
        className: "OpenResistor",
        classKind: "model",
        description: "Public resistor",
        baseClasses: [],
        components: [],
      });

      const gqlQuery = { query: "{ classes { className } }" };
      const sparqlQuery = "SELECT ?s WHERE { ?s ?p ?o } LIMIT 5";

      // Unauthenticated & outsider must get 404 on private package across GraphQL, RDF, versioned SPARQL, and global SPARQL
      for (const authHeaders of [{}, { Authorization: `Bearer ${outsiderToken}` }]) {
        const gqlRes = await request(kgApp)
          .post("/api/v1/libraries/@pkg_owner/secret-propulsion/1.0.0/graphql")
          .set(authHeaders)
          .send(gqlQuery);
        assert.strictEqual(gqlRes.status, 404);

        const rdfRes = await request(kgApp)
          .get("/api/v1/libraries/@pkg_owner/secret-propulsion/1.0.0/rdf")
          .set(authHeaders);
        assert.strictEqual(rdfRes.status, 404);

        const sparqlVerRes = await request(kgApp)
          .post("/api/v1/libraries/@pkg_owner/secret-propulsion/1.0.0/sparql")
          .set(authHeaders)
          .send({ query: sparqlQuery });
        assert.strictEqual(sparqlVerRes.status, 404);

        const sparqlGlobalRes = await request(kgApp)
          .get("/api/v1/sparql")
          .set(authHeaders)
          .query({ library: "@pkg_owner/secret-propulsion", version: "1.0.0", query: sparqlQuery });
        assert.strictEqual(sparqlGlobalRes.status, 404);
      }

      // Owner can access private package across all endpoints
      const ownerGql = await request(kgApp)
        .post("/api/v1/libraries/@pkg_owner/secret-propulsion/1.0.0/graphql")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send(gqlQuery);
      assert.strictEqual(ownerGql.status, 200);
      assert.strictEqual(ownerGql.body.data.classes[0].className, "Thruster");

      const ownerRdf = await request(kgApp)
        .get("/api/v1/libraries/@pkg_owner/secret-propulsion/1.0.0/rdf")
        .set("Authorization", `Bearer ${ownerToken}`);
      assert.strictEqual(ownerRdf.status, 200);
      assert.ok(ownerRdf.text.includes("Thruster"));

      const ownerSparql = await request(kgApp)
        .get("/api/v1/sparql")
        .set("Authorization", `Bearer ${ownerToken}`)
        .query({ library: "@pkg_owner/secret-propulsion", version: "1.0.0", query: sparqlQuery });
      assert.strictEqual(ownerSparql.status, 200);

      // Org internal package: outsider gets 404, org member gets 200
      const outsiderOrgGql = await request(kgApp)
        .post("/api/v1/libraries/@aerolabs/internal-avionics/1.0.0/graphql")
        .set("Authorization", `Bearer ${outsiderToken}`)
        .send(gqlQuery);
      assert.strictEqual(outsiderOrgGql.status, 404);

      const memberOrgGql = await request(kgApp)
        .post("/api/v1/libraries/@aerolabs/internal-avionics/1.0.0/graphql")
        .set("Authorization", `Bearer ${orgMemberToken}`)
        .send(gqlQuery);
      assert.strictEqual(memberOrgGql.status, 200);
      assert.strictEqual(memberOrgGql.body.data.classes[0].className, "FlightComputer");

      // Quarantined package returns 404 across all endpoints even with auth
      assert.strictEqual(
        (
          await request(kgApp)
            .post("/api/v1/libraries/QuarantinedLib/1.0.0/graphql")
            .set("Authorization", `Bearer ${ownerToken}`)
            .send(gqlQuery)
        ).status,
        404,
      );
      assert.strictEqual(
        (
          await request(kgApp)
            .get("/api/v1/libraries/QuarantinedLib/1.0.0/rdf")
            .set("Authorization", `Bearer ${ownerToken}`)
        ).status,
        404,
      );
      assert.strictEqual(
        (
          await request(kgApp)
            .post("/api/v1/libraries/QuarantinedLib/1.0.0/sparql")
            .set("Authorization", `Bearer ${ownerToken}`)
            .send({ query: sparqlQuery })
        ).status,
        404,
      );
      assert.strictEqual(
        (
          await request(kgApp)
            .get("/api/v1/sparql")
            .set("Authorization", `Bearer ${ownerToken}`)
            .query({ library: "QuarantinedLib", version: "1.0.0", query: sparqlQuery })
        ).status,
        404,
      );
      assert.strictEqual(
        (
          await request(kgApp)
            .post("/api/v1/libraries/DmcaQuarantinedLib/1.0.0/graphql")
            .set("Authorization", `Bearer ${ownerToken}`)
            .send(gqlQuery)
        ).status,
        404,
      );

      // Public package succeeds unauthenticated
      const pubGql = await request(kgApp).post("/api/v1/libraries/PublicOpenLib/1.0.0/graphql").send(gqlQuery);
      assert.strictEqual(pubGql.status, 200);
      assert.strictEqual(pubGql.body.data.classes[0].className, "OpenResistor");
    },
  );

  // 2. Centralized session JWT verification, HS384 support, token-type rejection, and npm-auth signing
  await t.test("verifySessionJwt rejects admin_sudo / 2fa_challenge / wrong claims and supports HS384", async () => {
    const sudoToken = jwt.sign(
      {
        id: owner.id,
        username: owner.username,
        email: owner.email,
        purpose: "admin_sudo",
        scope: "admin_sudo",
        sudo: true,
      },
      JWT_SECRET,
      { algorithm: "HS256", expiresIn: "15m" },
    );
    const challengeToken = jwt.sign(
      { id: owner.id, username: owner.username, email: owner.email, scope: "2fa_challenge", purpose: "2fa_challenge" },
      JWT_SECRET,
      { algorithm: "HS256", expiresIn: "5m" },
    );
    const wrongIssToken = jwt.sign(
      { id: owner.id, username: owner.username, email: owner.email, purpose: SESSION_JWT_PURPOSE },
      JWT_SECRET,
      { algorithm: "HS256", issuer: "rogue-issuer", audience: SESSION_JWT_AUDIENCE, expiresIn: "1h" },
    );
    const hs384Token = jwt.sign(
      {
        id: owner.id,
        username: owner.username,
        email: owner.email,
        purpose: SESSION_JWT_PURPOSE,
        tokenVersion: owner.token_version ?? 1,
      },
      JWT_SECRET,
      { algorithm: "HS384", issuer: SESSION_JWT_ISSUER, audience: SESSION_JWT_AUDIENCE, expiresIn: "1h" },
    );

    assert.strictEqual(verifySessionJwt(sudoToken), null);
    assert.strictEqual(verifySessionJwt(challengeToken), null);
    assert.strictEqual(verifySessionJwt(wrongIssToken), null);
    const verifiedHs384 = verifySessionJwt(hs384Token);
    assert.ok(verifiedHs384);
    assert.strictEqual(verifiedHs384.id, owner.id);

    // CNSA 2.0 mode rejects HS256 and accepts HS384
    const prevCnsa = process.env["MSX_CNSA_2_MODE"];
    process.env["MSX_CNSA_2_MODE"] = "true";
    try {
      assert.strictEqual(verifySessionJwt(ownerToken), null);
      assert.ok(verifySessionJwt(hs384Token));
    } finally {
      if (prevCnsa === undefined) delete process.env["MSX_CNSA_2_MODE"];
      else process.env["MSX_CNSA_2_MODE"] = prevCnsa;
    }

    // quota-guard resolveRequestUserId rejects admin_sudo & 2fa_challenge outside test dev-fallback
    const prevEnvForQuota = process.env["NODE_ENV"];
    process.env["NODE_ENV"] = "production";
    try {
      assert.strictEqual(
        resolveRequestUserId({ headers: { authorization: `Bearer ${sudoToken}` } } as express.Request, db),
        null,
      );
      assert.strictEqual(
        resolveRequestUserId({ headers: { authorization: `Bearer ${challengeToken}` } } as express.Request, db),
        null,
      );
      assert.strictEqual(
        resolveRequestUserId({ headers: { authorization: `Bearer ${hs384Token}` } } as express.Request, db),
        owner.id,
      );
    } finally {
      process.env["NODE_ENV"] = prevEnvForQuota;
    }

    // npm-auth signs canonical session JWT and rejects admin_sudo on /-/whoami
    const npmLoginRes = await request(app)
      .put(`/-/user/org.couchdb.user:${owner.username}`)
      .send({ name: owner.username, password: "OwnerPass123!" });
    assert.strictEqual(npmLoginRes.status, 201);
    const npmToken = npmLoginRes.body.token as string;
    const decodedNpm = jwt.decode(npmToken) as { purpose?: string; iss?: string; aud?: string };
    assert.strictEqual(decodedNpm.purpose, SESSION_JWT_PURPOSE);
    assert.strictEqual(decodedNpm.iss, SESSION_JWT_ISSUER);
    assert.strictEqual(decodedNpm.aud, SESSION_JWT_AUDIENCE);

    const whoamiOk = await request(app).get("/-/whoami").set("Authorization", `Bearer ${npmToken}`);
    assert.strictEqual(whoamiOk.status, 200);
    assert.strictEqual(whoamiOk.body.username, owner.username);

    const whoamiSudo = await request(app).get("/-/whoami").set("Authorization", `Bearer ${sudoToken}`);
    assert.strictEqual(whoamiSudo.status, 401);

    // Moderation appeal endpoint rejects admin_sudo token
    const appealSudo = await request(app)
      .post("/api/v1/users/me/appeals")
      .set("Authorization", `Bearer ${sudoToken}`)
      .send({ reason: "Test appeal" });
    assert.strictEqual(appealSudo.status, 401);
  });

  // 3. Weak secret rejection & seedInitialAdmin non-overwrite
  await t.test(
    "Weak secrets are rejected in production and seedInitialAdmin preserves rotated admin password",
    async () => {
      assert.strictEqual(isWeakSecret(undefined), true);
      assert.strictEqual(isWeakSecret("short"), true);
      assert.strictEqual(isWeakSecret("change-me-to-a-long-placeholder-secret-value"), true);
      assert.strictEqual(isWeakSecret("msx-audit-chain-v1", 10), true);
      assert.strictEqual(isWeakSecret("a8f4c1e9b2d7053a9e6f1c4b8d2a7e3f9c0b5d1e4a7f2c8b", 32), false);

      const prevNodeEnv = process.env["NODE_ENV"];
      const prevTotpKey = process.env["TOTP_ENCRYPTION_KEY"];
      const prevAuditSecret = process.env["AUDIT_HMAC_SECRET"];
      const prevAdminPw = process.env["ADMIN_INIT_PASSWORD"];
      const prevForceReset = process.env["ADMIN_INIT_FORCE_RESET"];

      try {
        // TOTP & AUDIT_HMAC_SECRET reject missing/weak keys in production
        process.env["NODE_ENV"] = "production";
        delete process.env["TOTP_ENCRYPTION_KEY"];
        assert.throws(() => resolveSecretKeyMaterial(), /TOTP_ENCRYPTION_KEY/);

        process.env["TOTP_ENCRYPTION_KEY"] = "change-me-placeholder-totp-key-32-chars";
        assert.throws(() => resolveSecretKeyMaterial(), /TOTP_ENCRYPTION_KEY/);

        process.env["TOTP_ENCRYPTION_KEY"] = "9f2b6c1e4a8d0f3e5b7c9a1d2e4f6b8c0a2d4e6f8b1c3e5a";
        assert.strictEqual(resolveSecretKeyMaterial(), "9f2b6c1e4a8d0f3e5b7c9a1d2e4f6b8c0a2d4e6f8b1c3e5a");

        process.env["AUDIT_HMAC_SECRET"] = "change-me-audit-hmac-placeholder-secret";
        assert.throws(
          () => db.logAudit({ actorId: owner.id, action: "weak_secret_test", resourceType: "auth" }),
          /AUDIT_HMAC_SECRET/,
        );
        process.env["AUDIT_HMAC_SECRET"] = "4b7d1f9e2a6c8e0b3d5f7a9c1e3b5d7f9a0c2e4b6d8f0a2c";

        // seedInitialAdmin rejects weak password in production
        const freshAdminDir = fs.mkdtempSync(path.join(os.tmpdir(), "seed-admin-test-"));
        const freshDb = new LibraryDatabase(freshAdminDir);
        try {
          process.env["ADMIN_INIT_PASSWORD"] = "changeme";
          await assert.rejects(() => seedInitialAdmin(freshDb), /ADMIN_INIT_PASSWORD/);

          // Seed with strong password
          const strongInitial = "InitialStrongAdminPass!2026";
          const rotatedPass = "RotatedAdminPassword!9876";
          process.env["ADMIN_INIT_PASSWORD"] = strongInitial;
          const seeded = await seedInitialAdmin(freshDb, { username: "rootadmin", email: "root@modelscript.test" });
          assert.strictEqual(seeded.created, true);

          // Rotate password in DB
          const adminRec = freshDb.getUserByUsername("rootadmin")!;
          freshDb.updatePassword(adminRec.id, await bcrypt.hash(rotatedPass, 10));

          // Restart without ADMIN_INIT_FORCE_RESET must NOT overwrite rotated password
          delete process.env["ADMIN_INIT_FORCE_RESET"];
          await seedInitialAdmin(freshDb, { username: "rootadmin", email: "root@modelscript.test" });
          assert.strictEqual(
            await bcrypt.compare(rotatedPass, freshDb.getPasswordHash(adminRec.id)!),
            true,
            "Rotated admin password must not be overwritten on restart",
          );

          // With ADMIN_INIT_FORCE_RESET=true it resets to env password
          process.env["ADMIN_INIT_FORCE_RESET"] = "true";
          await seedInitialAdmin(freshDb, { username: "rootadmin", email: "root@modelscript.test" });
          assert.strictEqual(
            await bcrypt.compare(strongInitial, freshDb.getPasswordHash(adminRec.id)!),
            true,
            "ADMIN_INIT_FORCE_RESET=true should reset password",
          );
        } finally {
          freshDb.db.close();
          fs.rmSync(freshAdminDir, { recursive: true, force: true });
        }
      } finally {
        process.env["NODE_ENV"] = prevNodeEnv;
        if (prevTotpKey === undefined) delete process.env["TOTP_ENCRYPTION_KEY"];
        else process.env["TOTP_ENCRYPTION_KEY"] = prevTotpKey;
        if (prevAuditSecret === undefined) delete process.env["AUDIT_HMAC_SECRET"];
        else process.env["AUDIT_HMAC_SECRET"] = prevAuditSecret;
        if (prevAdminPw === undefined) delete process.env["ADMIN_INIT_PASSWORD"];
        else process.env["ADMIN_INIT_PASSWORD"] = prevAdminPw;
        if (prevForceReset === undefined) delete process.env["ADMIN_INIT_FORCE_RESET"];
        else process.env["ADMIN_INIT_FORCE_RESET"] = prevForceReset;
      }
    },
  );

  // 4. Hosted MCP gateway hardening (?token= gating & PAT scopes / ip_allowlist)
  await t.test("MCP gateway gates ?token= in production and enforces PAT scopes and ip_allowlist", async () => {
    const prevNodeEnv = process.env["NODE_ENV"];
    const prevAllowQuery = process.env["ALLOW_QUERY_STRING_TOKEN"];
    const prevMcpFlag = process.env["FEATURE_FLAG_MCP_GATEWAY_SSE"];
    const prevLicenseEnforce = process.env["MSX_LICENSE_ENFORCE"];
    process.env["FEATURE_FLAG_MCP_GATEWAY_SSE"] = "true";
    process.env["MSX_LICENSE_ENFORCE"] = "false";

    try {
      // Create read-only PAT (no mcp scope) -> rejected with 403
      const readOnlyPatRes = await request(app)
        .post("/api/v1/auth/tokens")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ name: "pkg-read-only", scopes: ["packages:read"] });
      assert.strictEqual(readOnlyPatRes.status, 201);
      const readOnlyPat = readOnlyPatRes.body.token as string;

      const mcpReadOnlyRes = await request(app)
        .post("/api/v1/mcp")
        .set("Authorization", `Bearer ${readOnlyPat}`)
        .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      assert.strictEqual(mcpReadOnlyRes.status, 403);

      // Create admin-scoped PAT with IP allowlist 10.0.0.0/8
      const adminUser = db.createUser("mcp_admin", "mcpadmin@modelscript.test", "hash", {
        accountType: "admin",
        emailVerified: true,
        status: "active",
      });
      const adminSession = signSessionJwt({
        id: adminUser.id,
        username: adminUser.username,
        email: adminUser.email,
        accountType: "admin",
        role: "admin",
        tokenVersion: adminUser.token_version ?? 1,
      });
      const ipPatRes = await request(app)
        .post("/api/v1/auth/tokens")
        .set("Authorization", `Bearer ${adminSession}`)
        .send({ name: "mcp-ip-pat", scopes: ["*"], cidr: "10.0.0.0/8" });
      assert.strictEqual(ipPatRes.status, 201);
      const ipPat = ipPatRes.body.token as string;

      // Disallowed IP -> 403
      const blockedIpRes = await request(app)
        .post("/api/v1/mcp")
        .set("Authorization", `Bearer ${ipPat}`)
        .set("X-Forwarded-For", "192.168.1.50")
        .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      assert.strictEqual(blockedIpRes.status, 403);

      // Allowed IP -> passes auth (not 401/403)
      const allowedIpRes = await request(app)
        .post("/api/v1/mcp")
        .set("Authorization", `Bearer ${ipPat}`)
        .set("X-Forwarded-For", "10.1.2.3")
        .set("Accept", "application/json, text/event-stream")
        .send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
        });
      assert.notStrictEqual(allowedIpRes.status, 401);
      assert.notStrictEqual(allowedIpRes.status, 403);

      // Production ?token= gating
      process.env["NODE_ENV"] = "production";
      delete process.env["ALLOW_QUERY_STRING_TOKEN"];
      const queryBlocked = await request(app).get(`/api/v1/mcp/sse?token=${ownerToken}`);
      assert.strictEqual(queryBlocked.status, 401);
    } finally {
      process.env["NODE_ENV"] = prevNodeEnv;
      if (prevAllowQuery === undefined) delete process.env["ALLOW_QUERY_STRING_TOKEN"];
      else process.env["ALLOW_QUERY_STRING_TOKEN"] = prevAllowQuery;
      if (prevMcpFlag === undefined) delete process.env["FEATURE_FLAG_MCP_GATEWAY_SSE"];
      else process.env["FEATURE_FLAG_MCP_GATEWAY_SSE"] = prevMcpFlag;
      if (prevLicenseEnforce === undefined) delete process.env["MSX_LICENSE_ENFORCE"];
      else process.env["MSX_LICENSE_ENFORCE"] = prevLicenseEnforce;
    }
  });

  // 5. /resend-verification non-enumeration
  await t.test(
    "POST /api/v1/auth/resend-verification returns identical 200 response for verified, unverified, and unknown emails",
    async () => {
      db.createUser("unverified_enum", "unverified-enum@modelscript.test", "hash", {
        emailVerified: false,
        status: "pending_verification",
      });

      const verifiedRes = await request(app).post("/api/v1/auth/resend-verification").send({ email: owner.email });
      const unverifiedRes = await request(app)
        .post("/api/v1/auth/resend-verification")
        .send({ email: "unverified-enum@modelscript.test" });
      const unknownRes = await request(app)
        .post("/api/v1/auth/resend-verification")
        .send({ email: "nobody-here@modelscript.test" });

      assert.strictEqual(verifiedRes.status, 200);
      assert.strictEqual(unverifiedRes.status, 200);
      assert.strictEqual(unknownRes.status, 200);
      assert.strictEqual(verifiedRes.body.message, unverifiedRes.body.message);
      assert.strictEqual(verifiedRes.body.message, unknownRes.body.message);
    },
  );

  // 6. Redis replication for PKCE and OIDC JTI replay protection
  await t.test("PKCE and OIDC JTI replicate atomically to Redis when configured and fall back to memory", async () => {
    const mockRedis = createInMemoryMockRedis();

    // PKCE with Redis
    const pkce = await issuePkceChallengeAsync(mockRedis);
    const consumed1 = await consumePkceVerifierAsync(pkce.pkceId, mockRedis);
    const consumed2 = await consumePkceVerifierAsync(pkce.pkceId, mockRedis);
    assert.strictEqual(consumed1, pkce.codeVerifier);
    assert.strictEqual(consumed2, undefined);

    // PKCE fallback without Redis
    const localPkce = await issuePkceChallengeAsync(undefined);
    assert.strictEqual(await consumePkceVerifierAsync(localPkce.pkceId, undefined), localPkce.codeVerifier);
    assert.strictEqual(await consumePkceVerifierAsync(localPkce.pkceId, undefined), undefined);

    // OIDC JTI replay with Redis
    const idToken = jwt.sign({ iss: "https://idp.example.com", sub: "u1", jti: "unique-jti-redis-1" }, "idp-secret", {
      expiresIn: "10m",
    });
    assert.strictEqual(await recordAndCheckOidcJtiReplayAsync(idToken, mockRedis), true);
    assert.strictEqual(await recordAndCheckOidcJtiReplayAsync(idToken, mockRedis), false);

    // OIDC JTI fallback without Redis
    const localIdToken = jwt.sign(
      { iss: "https://idp.example.com", sub: "u1", jti: "unique-jti-local-1" },
      "idp-secret",
      { expiresIn: "10m" },
    );
    assert.strictEqual(await recordAndCheckOidcJtiReplayAsync(localIdToken, undefined), true);
    assert.strictEqual(await recordAndCheckOidcJtiReplayAsync(localIdToken, undefined), false);
  });
});

test("Launch Readiness: Structured JSON Logger, Secret Redaction & Error Reporter", async (t) => {
  await t.test("redactSecrets recursively redacts sensitive keys and token/JWT/query patterns", () => {
    const sampleJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEifQ.sig123";
    const samplePat = "ms_pat_live_9999abcdef1234";
    const circular: Record<string, unknown> = { ok: true };
    circular["self"] = circular;

    const redacted = redactSecrets({
      authorization: `Bearer ${sampleJwt}`,
      cookie: "modelscript_token=secret-cookie-val",
      nested: {
        password: "super-secret-password",
        secret: "webhook-signing-secret",
        token: "raw-token-val",
        embed_token: "embed-secret-val",
        apiKey: "ak-secret",
        accessKey: "aws-access-key",
        privateKey: "-----BEGIN PRIVATE KEY-----",
        tokenVersion: 3,
        urlWithQuery: `https://example.com/embed?token=${sampleJwt}&embed_token=emb_123&view=3d`,
        patNote: `Failed with ${samplePat} and Bearer bearer-secret-999`,
        brokerUrl: "mqtt://admin:brokerpass@mqtt.internal:1883",
      },
      arr: [`Authorization: Bearer ${sampleJwt}`, `embed_token=standalone_secret_42`],
      circular,
    }) as Record<string, unknown>;

    assert.strictEqual(redacted["authorization"], "[REDACTED]");
    assert.strictEqual(redacted["cookie"], "[REDACTED]");

    const nested = redacted["nested"] as Record<string, unknown>;
    assert.strictEqual(nested["password"], "[REDACTED]");
    assert.strictEqual(nested["secret"], "[REDACTED]");
    assert.strictEqual(nested["token"], "[REDACTED]");
    assert.strictEqual(nested["embed_token"], "[REDACTED]");
    assert.strictEqual(nested["apiKey"], "[REDACTED]");
    assert.strictEqual(nested["accessKey"], "[REDACTED]");
    assert.strictEqual(nested["privateKey"], "[REDACTED]");
    assert.strictEqual(nested["tokenVersion"], 3);

    const serialized = JSON.stringify(redacted);
    assert.ok(!serialized.includes(sampleJwt), "JWT must not appear in redacted output");
    assert.ok(!serialized.includes(samplePat), "PAT must not appear in redacted output");
    assert.ok(!serialized.includes("emb_123"), "embed_token query param must not appear");
    assert.ok(!serialized.includes("standalone_secret_42"), "embed_token= param must not appear");
    assert.ok(!serialized.includes("bearer-secret-999"), "Bearer secret must not appear");
    assert.ok(!serialized.includes("brokerpass"), "URL password must not appear");
    assert.ok(serialized.includes("[Circular]"), "Circular reference should be safely marked");
  });

  await t.test("logger emits single-line structured JSON with component and redacted metadata", () => {
    const infoLines: string[] = [];
    const warnLines: string[] = [];
    const errorLines: string[] = [];

    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    console.log = (...args: unknown[]) => {
      infoLines.push(args.map(String).join(" "));
    };
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map(String).join(" "));
    };
    console.error = (...args: unknown[]) => {
      errorLines.push(args.map(String).join(" "));
    };

    try {
      const childLog = logger.child("publish-worker");
      childLog.info("Started job", {
        package: "ThermoLib",
        authorization: "Bearer secret-jwt-token",
        url: "https://modelscript.org/view?token=leak123",
      });
      childLog.warn("Partial artifact warning", { embed_token: "emb_leak" });
      childLog.error("Job failed", new Error("Failed using ms_pat_abc123456"));
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    }

    assert.strictEqual(infoLines.length, 1);
    assert.strictEqual(warnLines.length, 1);
    assert.strictEqual(errorLines.length, 1);

    assert.ok(!infoLines[0]!.includes("\n"));
    const parsedInfo = JSON.parse(infoLines[0]!) as Record<string, unknown>;
    assert.strictEqual(parsedInfo["level"], "info");
    assert.strictEqual(parsedInfo["component"], "publish-worker");
    assert.strictEqual(parsedInfo["message"], "Started job");
    assert.strictEqual(parsedInfo["package"], "ThermoLib");
    assert.strictEqual(parsedInfo["authorization"], "[REDACTED]");
    assert.strictEqual(parsedInfo["url"], "https://modelscript.org/view?token=[REDACTED]");
    assert.ok(typeof parsedInfo["timestamp"] === "string" && !Number.isNaN(Date.parse(parsedInfo["timestamp"])));

    const parsedWarn = JSON.parse(warnLines[0]!) as Record<string, unknown>;
    assert.strictEqual(parsedWarn["level"], "warn");
    assert.strictEqual(parsedWarn["component"], "publish-worker");
    assert.strictEqual(parsedWarn["embed_token"], "[REDACTED]");

    const parsedError = JSON.parse(errorLines[0]!) as Record<string, unknown>;
    assert.strictEqual(parsedError["level"], "error");
    assert.strictEqual(parsedError["component"], "publish-worker");
    const errMeta = parsedError["error"] as Record<string, unknown>;
    assert.ok(String(errMeta["message"]).includes("[REDACTED]"));
    assert.ok(!String(errMeta["message"]).includes("ms_pat_abc123456"));
  });

  await t.test("registerErrorReporter receives sanitized error + redacted context and isolates failures", () => {
    const reported: Array<{ err: unknown; context: Record<string, unknown> | undefined }> = [];
    const unregister = registerErrorReporter((err, context) => {
      reported.push({ err, context });
    });

    try {
      const boom = new Error("Upstream failed with Bearer top-secret-bearer");
      reportError(boom, {
        component: "main",
        authorization: "Bearer another-secret",
        requestId: "req-42",
      });

      assert.strictEqual(reported.length, 1);
      const first = reported[0]!;
      assert.ok(first.err instanceof Error);
      assert.ok(!first.err.message.includes("top-secret-bearer"));
      assert.ok(first.err.message.includes("Bearer [REDACTED]"));
      assert.strictEqual(first.context?.["component"], "main");
      assert.strictEqual(first.context?.["requestId"], "req-42");
      assert.strictEqual(first.context?.["authorization"], "[REDACTED]");

      // Throwing reporter must never propagate exceptions to caller
      registerErrorReporter(() => {
        throw new Error("reporter crashed");
      });
      assert.doesNotThrow(() => reportError(new Error("normal error"), { component: "main" }));

      // Unregister / null clears reporter
      registerErrorReporter(null);
      reportError(new Error("ignored"), { component: "main" });
      assert.strictEqual(reported.length, 1);
    } finally {
      unregister();
      registerErrorReporter(null);
    }
  });
});
