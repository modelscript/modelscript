// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import { OidcService, type OidcDatabaseAdapter, type OidcUserRecord } from "../src/auth/oidc.js";

describe("Enterprise OidcService (RS256 Verification & Security Hardening)", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const ISSUER = "https://idp.example.com/v2.0";
  const CLIENT_ID = "msx-enterprise-client";

  function makeService(): OidcService {
    const svc = new OidcService({
      issuerUrl: ISSUER,
      clientId: CLIENT_ID,
      clientSecret: "secret",
      adminGroup: "Engineering-Admins",
    });
    svc.registerStaticSigningKey("rsa-key-1", publicKey);
    return svc;
  }

  it("verifies a valid RS256 ID token signed with a registered public key", async () => {
    const svc = makeService();
    const token = jwt.sign(
      {
        sub: "sub-001",
        email: "Alice@Example.COM",
        name: "Alice",
        preferred_username: "alice",
        groups: ["Engineering-Admins"],
      },
      privateKey,
      { algorithm: "RS256", keyid: "rsa-key-1", issuer: ISSUER, audience: CLIENT_ID },
    );

    const claims = await svc.verifyIdToken(token);
    assert.equal(claims.sub, "sub-001");
    assert.equal(claims.email, "alice@example.com");
    assert.equal(claims.preferred_username, "alice");
    assert.deepEqual(claims.groups, ["Engineering-Admins"]);
  });

  it("rejects HS256 symmetric tokens even when NODE_ENV === 'test'", async () => {
    const prev = process.env["NODE_ENV"];
    process.env["NODE_ENV"] = "test";
    try {
      const svc = makeService();
      const hsToken = jwt.sign({ sub: "attacker", email: "attacker@example.com" }, "dummy-secret", {
        algorithm: "HS256",
        issuer: ISSUER,
        audience: CLIENT_ID,
      });

      await assert.rejects(() => svc.verifyIdToken(hsToken));
    } finally {
      process.env["NODE_ENV"] = prev;
    }
  });

  it("rejects unsigned alg=none tokens", async () => {
    const svc = makeService();
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ sub: "u1", email: "u1@example.com" })).toString("base64url");
    await assert.rejects(() => svc.verifyIdToken(`${header}.${payload}.`), /unsigned tokens/i);
  });

  it("rejects RS256 tokens with mismatched audience or issuer", async () => {
    const svc = makeService();
    const badAud = jwt.sign({ sub: "u2", email: "u2@example.com" }, privateKey, {
      algorithm: "RS256",
      keyid: "rsa-key-1",
      issuer: ISSUER,
      audience: "wrong-client",
    });
    await assert.rejects(() => svc.verifyIdToken(badAud), /jwt audience invalid/i);

    const badIss = jwt.sign({ sub: "u2", email: "u2@example.com" }, privateKey, {
      algorithm: "RS256",
      keyid: "rsa-key-1",
      issuer: "https://evil.example.com",
      audience: CLIENT_ID,
    });
    await assert.rejects(() => svc.verifyIdToken(badIss), /jwt issuer invalid/i);
  });

  it("rejects empty or non-string ID tokens", async () => {
    const svc = makeService();
    await assert.rejects(() => svc.verifyIdToken(""), /non-empty string/i);
  });

  it("B-12: propagates string nonce in verifyIdToken() and extractClaims()", async () => {
    const svc = makeService();
    const tokenWithNonce = jwt.sign(
      {
        sub: "sub-nonce-1",
        email: "nonce@example.com",
        nonce: "nonce-xyz-123",
      },
      privateKey,
      { algorithm: "RS256", keyid: "rsa-key-1", issuer: ISSUER, audience: CLIENT_ID },
    );

    const verifiedClaims = await svc.verifyIdToken(tokenWithNonce);
    assert.equal(verifiedClaims.nonce, "nonce-xyz-123");

    const extractedClaims = svc.extractClaims(tokenWithNonce);
    assert.equal(extractedClaims.nonce, "nonce-xyz-123");

    const tokenWithoutNonce = jwt.sign(
      {
        sub: "sub-nonce-2",
        email: "no-nonce@example.com",
        nonce: 12345,
      },
      privateKey,
      { algorithm: "RS256", keyid: "rsa-key-1", issuer: ISSUER, audience: CLIENT_ID },
    );
    const verifiedNoNonce = await svc.verifyIdToken(tokenWithoutNonce);
    assert.equal(verifiedNoNonce.nonce, undefined);
    const extractedNoNonce = svc.extractClaims(tokenWithoutNonce);
    assert.equal(extractedNoNonce.nonce, undefined);
  });

  it("B-12: honors configured adminGroup only and rejects hardcoded 'admin'/'administrators' fallback", async () => {
    const prevJwt = process.env["JWT_SECRET"];
    process.env["JWT_SECRET"] = "test-oidc-jwt-secret";
    try {
      const svc = new OidcService({
        issuerUrl: ISSUER,
        clientId: CLIENT_ID,
        clientSecret: "secret",
        adminGroup: "Custom-EE-Admins",
      });

      const users: OidcUserRecord[] = [];
      const oauthLinks: Array<{ user_id: number; provider: string; providerAccountId: string }> = [];
      const db: OidcDatabaseAdapter = {
        getOAuthAccount(provider, providerAccountId) {
          const found = oauthLinks.find((l) => l.provider === provider && l.providerAccountId === providerAccountId);
          return found ? { user_id: found.user_id } : undefined;
        },
        getOAuthAccountByUserId(userId, provider) {
          return oauthLinks.find((l) => l.user_id === userId && l.provider === provider);
        },
        linkOAuthAccount(userId, provider, providerAccountId) {
          oauthLinks.push({ user_id: userId, provider, providerAccountId });
        },
        updateOAuthTokens() {},
        getUserById<T extends OidcUserRecord = OidcUserRecord>(id: number) {
          return users.find((u) => u.id === id) as T | undefined;
        },
        getUserByEmail<T extends OidcUserRecord = OidcUserRecord>(email: string) {
          return users.find((u) => u.email === email) as T | undefined;
        },
        getUserByUsername<T extends OidcUserRecord = OidcUserRecord>(username: string) {
          return users.find((u) => u.username === username) as T | undefined;
        },
        setUserAccountType(userId, accountType) {
          const u = users.find((x) => x.id === userId);
          if (u) u.account_type = accountType;
        },
        createUser(username, email, _passwordHash, opts) {
          const rec: OidcUserRecord = {
            id: users.length + 1,
            username,
            email,
            account_type: opts?.accountType ?? "user",
            email_verified: opts?.emailVerified ? 1 : 0,
            status: opts?.status ?? "active",
            token_version: 1,
          };
          users.push(rec);
          return { id: rec.id };
        },
        logAudit() {},
      };

      const genericAdminRes = await svc.handleOidcLogin(db, {
        sub: "sub-generic-admin",
        email: "generic-admin@example.com",
        preferred_username: "generic_admin",
        groups: ["admin", "administrators"],
        roles: ["admin", "administrators"],
      });
      assert.equal(genericAdminRes.user.account_type, "user");

      const configuredAdminRes = await svc.handleOidcLogin(db, {
        sub: "sub-configured-admin",
        email: "configured-admin@example.com",
        preferred_username: "configured_admin",
        groups: ["Custom-EE-Admins"],
      });
      assert.equal(configuredAdminRes.user.account_type, "admin");

      // Unconfigured OIDC_ADMIN_GROUP defaults to "" so 'Engineering-Admins' does NOT implicitly elevate
      const prevAdminGroup = process.env["OIDC_ADMIN_GROUP"];
      delete process.env["OIDC_ADMIN_GROUP"];
      try {
        const unconfiguredSvc = new OidcService({
          issuerUrl: ISSUER,
          clientId: CLIENT_ID,
          clientSecret: "secret",
        });
        const implicitRes = await unconfiguredSvc.handleOidcLogin(db, {
          sub: "sub-implicit-eng-admin",
          email: "implicit-admin@example.com",
          preferred_username: "implicit_admin",
          groups: ["Engineering-Admins"],
        });
        assert.equal(implicitRes.user.account_type, "user");
      } finally {
        if (prevAdminGroup === undefined) delete process.env["OIDC_ADMIN_GROUP"];
        else process.env["OIDC_ADMIN_GROUP"] = prevAdminGroup;
      }
    } finally {
      if (prevJwt === undefined) delete process.env["JWT_SECRET"];
      else process.env["JWT_SECRET"] = prevJwt;
    }
  });
});
