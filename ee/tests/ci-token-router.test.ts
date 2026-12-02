// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import express, { type Request } from "express";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createCiTokenRouter } from "../src/auth/ci-token-router.js";
import { type CiServiceTokenClaims } from "../src/auth/ci-workload-auth.js";
import {
  ALL_ENTERPRISE_FEATURES,
  createEnterpriseComplianceRouter,
  createGatekeeperRouter,
  generateLicenseKeyPair,
  signEnterpriseLicense,
  verifyCiOidcJwtSignature,
  type CiOidcJwksDocument,
  type CiServiceTokenClaims as ExportedCiServiceTokenClaims,
  type JwkRsaPublicKey,
  type NormalizedCiOidcClaims,
} from "../src/index.js";

async function withTestServer(
  configure: (app: express.Express) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use((req, _res, next) => {
    const rawUser = req.headers["x-test-user"];
    if (typeof rawUser === "string") {
      (req as Request & { user?: unknown }).user = JSON.parse(rawUser);
    }
    next();
  });
  configure(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> | T {
  const prev = new Map<string, string | undefined>();
  for (const [key, val] of Object.entries(vars)) {
    prev.set(key, process.env[key]);
    if (val === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = val;
  }
  const restore = () => {
    for (const [key, val] of prev.entries()) {
      if (val === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = val;
    }
  };
  try {
    const res = fn();
    if (res && typeof (res as Promise<T>).then === "function") {
      return (res as Promise<T>).finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

function createTempAirgapBundle(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-ci-airgap-bundle-"));
  const filePath = path.join(dir, "stdlib/Modelica/package.mo");
  const content = "package Modelica end Modelica;\n";
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf-8");
  const sha256 = crypto.createHash("sha256").update(content).digest("hex");
  fs.writeFileSync(
    path.join(dir, "bundle-manifest.json"),
    JSON.stringify({ entries: [{ path: "stdlib/Modelica/package.mo", sha256 }] }, null, 2),
    "utf-8",
  );
  return dir;
}

function signRs256Jwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: crypto.KeyObject,
): string {
  const headerB64 = Buffer.from(JSON.stringify(header), "utf-8").toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = crypto.sign("RSA-SHA256", Buffer.from(signingInput, "utf-8"), privateKey).toString("base64url");
  return `${signingInput}.${sigB64}`;
}

function signHs256Jwt(header: Record<string, unknown>, payload: Record<string, unknown>, secret: string): string {
  const headerB64 = Buffer.from(JSON.stringify(header), "utf-8").toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = crypto.createHmac("sha256", secret).update(signingInput, "utf-8").digest("base64url");
  return `${signingInput}.${sigB64}`;
}

describe("CI Token Admin Router & Scoped Workload Auth Wiring", () => {
  const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
  const nowSec = Math.floor(Date.now() / 1000);
  const fullLicenseToken = signEnterpriseLicense(
    {
      sub: "ci-router-test-org",
      org: "CI Router Test Org",
      tier: "appliance",
      seats: 25,
      features: [...ALL_ENTERPRISE_FEATURES],
      iat: nowSec - 10,
      exp: nowSec + 3600,
    },
    privateKeyPem,
  );
  const missingSsoLicenseToken = signEnterpriseLicense(
    {
      sub: "ci-router-no-sso",
      org: "CI Router Test Org",
      tier: "enterprise",
      seats: 10,
      features: ["airgap_compliance"],
      iat: nowSec - 10,
      exp: nowSec + 3600,
    },
    privateKeyPem,
  );

  const ciSecret = "prod-ci-workload-hmac-secret-987654321";

  it("gates POST /ee/ci-tokens/mint on saml_oidc_sso + admin/auditor in production and supports verify", async () => {
    await withEnv(
      {
        NODE_ENV: "production",
        MSX_LICENSE_ENFORCE: "true",
        MSX_LICENSE_PUBLIC_KEY: publicKeyPem,
        MSX_LICENSE_KEY: fullLicenseToken,
        MSX_CI_TOKEN_SECRET: ciSecret,
        JWT_SECRET: undefined,
      },
      () =>
        withTestServer(
          (app) => {
            app.use("/api/v1", createCiTokenRouter());
          },
          async (baseUrl) => {
            // 1. Missing saml_oidc_sso license entitlement -> 403
            process.env["MSX_LICENSE_KEY"] = missingSsoLicenseToken;
            const noFeatureRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/mint`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-test-user": JSON.stringify({ id: 1, role: "admin" }),
              },
              body: JSON.stringify({ sub: "runner-1", scopes: ["ci:gate"] }),
            });
            assert.equal(noFeatureRes.status, 403);

            // Restore full license
            process.env["MSX_LICENSE_KEY"] = fullLicenseToken;

            // 2. Unauthenticated in production -> 401
            const unauthRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/mint`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ sub: "runner-1", scopes: ["ci:gate"] }),
            });
            assert.equal(unauthRes.status, 401);

            // 3. Non-admin standard user in production -> 403
            const userRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/mint`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-test-user": JSON.stringify({ id: 2, role: "user", accountType: "user" }),
              },
              body: JSON.stringify({ sub: "runner-1", scopes: ["ci:gate"] }),
            });
            assert.equal(userRes.status, 403);

            // 4. Invalid request body -> 400
            const invalidScopeRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/mint`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-test-user": JSON.stringify({ id: 1, role: "admin" }),
              },
              body: JSON.stringify({ sub: "runner-1", scopes: ["invalid:scope"] }),
            });
            assert.equal(invalidScopeRes.status, 400);

            // 5. Authenticated admin mints scoped CI token -> 201
            const mintRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/mint`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-test-user": JSON.stringify({ id: 1, role: "admin" }),
              },
              body: JSON.stringify({
                sub: "gitlab-grid-runner",
                orgId: "iso-ops",
                scopes: ["ci:gate", "dossier:read"],
                repoAllowlist: ["iso-ops/*"],
                ttlSeconds: 600,
              }),
            });
            assert.equal(mintRes.status, 201);
            const minted = (await mintRes.json()) as { token: string; claims: CiServiceTokenClaims };
            assert.ok(minted.token.startsWith("msx_ci_"));
            assert.equal(minted.claims.sub, "gitlab-grid-runner");
            assert.equal(minted.claims.orgId, "iso-ops");
            assert.deepEqual(minted.claims.scopes, ["ci:gate", "dossier:read"]);
            assert.deepEqual(minted.claims.repoAllowlist, ["iso-ops/*"]);

            // 6. Verify endpoint succeeds for valid token, scope, and repo -> 200
            const verifyOkRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/verify`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                token: minted.token,
                requiredScope: "ci:gate",
                repo: "iso-ops/ercot-solar-200mw",
              }),
            });
            assert.equal(verifyOkRes.status, 200);
            const verifyOkBody = (await verifyOkRes.json()) as { valid: boolean; claims: CiServiceTokenClaims };
            assert.equal(verifyOkBody.valid, true);
            assert.equal(verifyOkBody.claims.sub, "gitlab-grid-runner");

            // 7. Verify endpoint rejects missing scope -> 403
            const verifyScopeRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/verify`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                token: minted.token,
                requiredScope: "airgap:verify",
                repo: "iso-ops/ercot-solar-200mw",
              }),
            });
            assert.equal(verifyScopeRes.status, 403);
            const verifyScopeBody = (await verifyScopeRes.json()) as { valid: boolean; reason: string };
            assert.equal(verifyScopeBody.valid, false);
            assert.match(verifyScopeBody.reason, /airgap:verify/);

            // 8. Verify endpoint rejects tampered token -> 401
            const verifyBadSigRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/verify`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                token: `${minted.token}tampered`,
              }),
            });
            assert.equal(verifyBadSigRes.status, 401);
            const verifyBadSigBody = (await verifyBadSigRes.json()) as { valid: boolean; reason: string };
            assert.equal(verifyBadSigBody.valid, false);
          },
        ),
    );
  });

  it("fails closed with 500 on mint and verify in production when CI secret is unconfigured", async () => {
    await withEnv(
      {
        NODE_ENV: "production",
        MSX_LICENSE_ENFORCE: "true",
        MSX_LICENSE_PUBLIC_KEY: publicKeyPem,
        MSX_LICENSE_KEY: fullLicenseToken,
        MSX_CI_TOKEN_SECRET: undefined,
        JWT_SECRET: undefined,
      },
      () =>
        withTestServer(
          (app) => {
            app.use("/api/v1", createCiTokenRouter());
          },
          async (baseUrl) => {
            const mintRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/mint`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-test-user": JSON.stringify({ id: 1, role: "admin" }),
              },
              body: JSON.stringify({ sub: "runner-1", scopes: ["ci:gate"] }),
            });
            assert.equal(mintRes.status, 500);

            const verifyRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/verify`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ token: "msx_ci_abc.def" }),
            });
            assert.equal(verifyRes.status, 500);
          },
        ),
    );
  });

  it("authorizes minted ci:gate and airgap:verify tokens in production and rejects missing-scope tokens with 403", async () => {
    const bundleDir = createTempAirgapBundle();
    const complianceCtx = {
      isFeatureFlagEnabled: () => false,
      hasAdminUser: () => true,
      isDatabaseOpen: () => true,
      isGeoIpReady: () => true,
      isGeoIpFallbackActive: () => false,
      getMailerDriver: () => "disabled",
      sanctionedCountriesCount: 24,
      sanctionedRegionsCount: 5,
    };

    try {
      await withEnv(
        {
          NODE_ENV: "production",
          MSX_LICENSE_ENFORCE: "true",
          MSX_LICENSE_PUBLIC_KEY: publicKeyPem,
          MSX_LICENSE_KEY: fullLicenseToken,
          MSX_CI_TOKEN_SECRET: ciSecret,
          AIRGAP_ENFORCED: "true",
          ENTERPRISE_APPLIANCE: "true",
          TELEMETRY_ENABLED: "false",
          FEDERATION_MODE: "disabled",
          MSX_AIRGAP_OFFLINE_BUNDLE_DIR: bundleDir,
        },
        () =>
          withTestServer(
            (app) => {
              app.use("/api/v1", createCiTokenRouter());
              app.use("/api/v1", createGatekeeperRouter());
              app.use("/api/v1", createEnterpriseComplianceRouter(complianceCtx));
            },
            async (baseUrl) => {
              // Mint a ci:gate token
              const gateMintRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/mint`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-test-user": JSON.stringify({ id: 1, role: "admin" }),
                },
                body: JSON.stringify({
                  sub: "ci-gate-runner",
                  scopes: ["ci:gate"],
                }),
              });
              assert.equal(gateMintRes.status, 201);
              const { token: gateToken } = (await gateMintRes.json()) as { token: string };

              // Mint an airgap:verify token
              const airgapMintRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/mint`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-test-user": JSON.stringify({ id: 1, role: "admin" }),
                },
                body: JSON.stringify({
                  sub: "ci-airgap-verifier",
                  scopes: ["airgap:verify"],
                }),
              });
              assert.equal(airgapMintRes.status, 201);
              const { token: airgapToken } = (await airgapMintRes.json()) as { token: string };

              // 1. ci:gate token works on POST /grid-gatekeeper/evaluate via Authorization: Bearer
              const gatePayload = JSON.stringify({
                submissionId: "SUB-CI-001",
                plantName: "SOLAR_CI_GATE_100MW",
                hasRawPowerFlow: true,
                hasDyrDynamics: true,
                hasPscadModel: true,
                staticDiagnosticCount: { errors: 0, warnings: 0 },
                flatStartMaxDriftPercent: 0.01,
                lowestStableScr: 1.2,
                lvrtPass: true,
                hvrtPass: true,
                emtRmsNrmse: 0.02,
              });
              const gateOkRes = await fetch(`${baseUrl}/api/v1/grid-gatekeeper/evaluate`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  Authorization: `Bearer ${gateToken}`,
                },
                body: gatePayload,
              });
              assert.equal(gateOkRes.status, 200);
              const gateBody = (await gateOkRes.json()) as { overallVerdict: string };
              assert.equal(gateBody.overallVerdict, "APPROVED");

              // 2. ci:gate token also works via X-MSX-CI-Token header
              const gateHeaderOkRes = await fetch(`${baseUrl}/api/v1/grid-gatekeeper/evaluate`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "X-MSX-CI-Token": gateToken,
                },
                body: gatePayload,
              });
              assert.equal(gateHeaderOkRes.status, 200);

              // 3. airgap:verify token lacks ci:gate -> 403 on POST /grid-gatekeeper/evaluate
              const gateForbiddenRes = await fetch(`${baseUrl}/api/v1/grid-gatekeeper/evaluate`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  Authorization: `Bearer ${airgapToken}`,
                },
                body: gatePayload,
              });
              assert.equal(gateForbiddenRes.status, 403);

              // 4. airgap:verify token works on GET /compliance/airgap/self-test -> 200
              const airgapOkRes = await fetch(`${baseUrl}/api/v1/compliance/airgap/self-test`, {
                headers: { Authorization: `Bearer ${airgapToken}` },
              });
              assert.equal(airgapOkRes.status, 200);
              const airgapBody = (await airgapOkRes.json()) as { ok: boolean; status: string };
              assert.equal(airgapBody.ok, true);
              assert.equal(airgapBody.status, "pass");

              // 5. ci:gate token lacks airgap:verify -> 403 on GET /compliance/airgap/self-test
              const airgapForbiddenRes = await fetch(`${baseUrl}/api/v1/compliance/airgap/self-test`, {
                headers: { "X-MSX-CI-Token": gateToken },
              });
              assert.equal(airgapForbiddenRes.status, 403);

              // 6. Invalid CI token -> 401 on both endpoints
              const invalidCiRes = await fetch(`${baseUrl}/api/v1/compliance/airgap/self-test`, {
                headers: { Authorization: "Bearer msx_ci_bad.sig" },
              });
              assert.equal(invalidCiRes.status, 401);

              // 7. CI token cannot mint new CI tokens on POST /ee/ci-tokens/mint -> 401
              const mintWithCiRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/mint`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  Authorization: `Bearer ${gateToken}`,
                },
                body: JSON.stringify({ sub: "escalated-runner", scopes: ["airgap:verify"] }),
              });
              assert.equal(mintWithCiRes.status, 401);
            },
          ),
      );
    } finally {
      fs.rmSync(bundleDir, { recursive: true, force: true });
    }
  });

  it("exchanges RS256 OIDC JWT via JWKS for scoped msx_ci_ token and authorizes gatekeeper in production", async () => {
    const trustedKeys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const wrongKeys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const trustedJwk = trustedKeys.publicKey.export({ format: "jwk" }) as JwkRsaPublicKey;
    const jwks: CiOidcJwksDocument = {
      keys: [
        {
          kty: "RSA",
          kid: "oidc-key-2026",
          n: trustedJwk.n,
          e: trustedJwk.e,
          alg: "RS256",
          use: "sig",
        },
      ],
    };

    const testNowSec = Math.floor(Date.now() / 1000);
    const validClaims = {
      iss: "https://token.actions.githubusercontent.com",
      aud: "modelscript-ee",
      sub: "repo:iso-ops/ercot-solar-200mw:ref:refs/heads/main",
      repository: "iso-ops/ercot-solar-200mw",
      ref: "refs/heads/main",
      ref_protected: true,
      iat: testNowSec - 10,
      exp: testNowSec + 600,
    };

    // Single-key JWKS allows RS256 JWT without kid header, while rejecting alg=none
    const noKidJwt = signRs256Jwt({ alg: "RS256", typ: "JWT" }, validClaims, trustedKeys.privateKey);
    const noKidSigCheck = verifyCiOidcJwtSignature(noKidJwt, jwks);
    assert.equal(noKidSigCheck.valid, true);

    const noneAlgJwt = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(
      JSON.stringify(validClaims),
    ).toString("base64url")}.unsigned`;
    const noneAlgCheck = verifyCiOidcJwtSignature(noneAlgJwt, jwks);
    assert.equal(noneAlgCheck.valid, false);

    await withEnv(
      {
        NODE_ENV: "production",
        MSX_LICENSE_ENFORCE: "true",
        MSX_LICENSE_PUBLIC_KEY: publicKeyPem,
        MSX_LICENSE_KEY: fullLicenseToken,
        MSX_CI_TOKEN_SECRET: ciSecret,
        JWT_SECRET: undefined,
        MSX_CI_OIDC_JWKS_JSON: JSON.stringify(jwks),
        MSX_CI_OIDC_ALLOWED_ISSUERS: "https://token.actions.githubusercontent.com",
        MSX_CI_OIDC_AUDIENCE: "modelscript-ee",
        MSX_CI_OIDC_ALLOWED_REPOSITORIES: "iso-ops/*",
        MSX_CI_OIDC_PROTECTED_ONLY: "true",
      },
      () =>
        withTestServer(
          (app) => {
            app.use("/api/v1", createCiTokenRouter());
            app.use("/api/v1", createGatekeeperRouter());
          },
          async (baseUrl) => {
            // 1. Exchange valid RS256 OIDC JWT (defaults scopes to ["ci:gate"], caps TTL <= 3600)
            const validJwt = signRs256Jwt(
              { alg: "RS256", typ: "JWT", kid: "oidc-key-2026" },
              validClaims,
              trustedKeys.privateKey,
            );
            const exchangeRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/exchange-oidc`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ idToken: validJwt, ttlSeconds: 7200 }),
            });
            assert.equal(exchangeRes.status, 201);
            const exchanged = (await exchangeRes.json()) as {
              token: string;
              claims: ExportedCiServiceTokenClaims;
              oidcClaims: NormalizedCiOidcClaims;
            };
            assert.ok(exchanged.token.startsWith("msx_ci_"));
            assert.deepEqual(exchanged.claims.scopes, ["ci:gate"]);
            assert.deepEqual(exchanged.claims.repoAllowlist, ["iso-ops/ercot-solar-200mw"]);
            assert.equal(exchanged.claims.exp - exchanged.claims.iat, 3600);
            assert.equal(exchanged.oidcClaims.repository, "iso-ops/ercot-solar-200mw");
            assert.equal(exchanged.oidcClaims.refProtected, true);

            // 2. Exchanged msx_ci_ token authorizes POST /api/v1/grid-gatekeeper/evaluate in production
            const gatePayload = JSON.stringify({
              submissionId: "SUB-OIDC-001",
              plantName: "ERCOT_SOLAR_200MW",
              hasRawPowerFlow: true,
              hasDyrDynamics: true,
              hasPscadModel: true,
              staticDiagnosticCount: { errors: 0, warnings: 0 },
              flatStartMaxDriftPercent: 0.01,
              lowestStableScr: 1.2,
              lvrtPass: true,
              hvrtPass: true,
              emtRmsNrmse: 0.02,
            });
            const gateOkRes = await fetch(`${baseUrl}/api/v1/grid-gatekeeper/evaluate`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                Authorization: `Bearer ${exchanged.token}`,
                "x-msx-ci-repo": "iso-ops/ercot-solar-200mw",
              },
              body: gatePayload,
            });
            assert.equal(gateOkRes.status, 200);
            const gateBody = (await gateOkRes.json()) as { overallVerdict: string };
            assert.equal(gateBody.overallVerdict, "APPROVED");

            // 3. Mismatched repository context is rejected with 403
            const gateWrongRepoRes = await fetch(`${baseUrl}/api/v1/grid-gatekeeper/evaluate`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                Authorization: `Bearer ${exchanged.token}`,
                "x-msx-ci-repo": "other-org/unrelated-repo",
              },
              body: gatePayload,
            });
            assert.equal(gateWrongRepoRes.status, 403);

            // 4. Reject HS256 JWT (algorithm confusion attack) -> 401
            const hs256Jwt = signHs256Jwt(
              { alg: "HS256", typ: "JWT", kid: "oidc-key-2026" },
              validClaims,
              "shared-hmac-secret",
            );
            const hs256Res = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/exchange-oidc`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ idToken: hs256Jwt }),
            });
            assert.equal(hs256Res.status, 401);

            // 5. Reject JWT signed by wrong RSA key -> 401
            const wrongKeyJwt = signRs256Jwt(
              { alg: "RS256", typ: "JWT", kid: "oidc-key-2026" },
              validClaims,
              wrongKeys.privateKey,
            );
            const wrongKeyRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/exchange-oidc`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ idToken: wrongKeyJwt }),
            });
            assert.equal(wrongKeyRes.status, 401);

            // 6. Reject untrusted issuer -> 403
            const untrustedIssJwt = signRs256Jwt(
              { alg: "RS256", typ: "JWT", kid: "oidc-key-2026" },
              { ...validClaims, iss: "https://untrusted-ci.example.com" },
              trustedKeys.privateKey,
            );
            const untrustedIssRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/exchange-oidc`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ idToken: untrustedIssJwt }),
            });
            assert.equal(untrustedIssRes.status, 403);

            // 7. Reject non-protected branch -> 403
            const unprotectedBranchJwt = signRs256Jwt(
              { alg: "RS256", typ: "JWT", kid: "oidc-key-2026" },
              { ...validClaims, ref: "refs/heads/feature/dev", ref_protected: false },
              trustedKeys.privateKey,
            );
            const unprotectedRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/exchange-oidc`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ idToken: unprotectedBranchJwt }),
            });
            assert.equal(unprotectedRes.status, 403);

            // 8. Reject invalid scopes -> 400
            const badScopeRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/exchange-oidc`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ idToken: validJwt, scopes: ["invalid:scope"] }),
            });
            assert.equal(badScopeRes.status, 400);
          },
        ),
    );
  });

  it("fails closed with 500 on exchange-oidc when OIDC JWKS or policy is unconfigured", async () => {
    await withEnv(
      {
        NODE_ENV: "production",
        MSX_LICENSE_ENFORCE: "true",
        MSX_LICENSE_PUBLIC_KEY: publicKeyPem,
        MSX_LICENSE_KEY: fullLicenseToken,
        MSX_CI_TOKEN_SECRET: ciSecret,
        MSX_CI_OIDC_JWKS_JSON: undefined,
        MSX_CI_OIDC_ALLOWED_ISSUERS: undefined,
        MSX_CI_OIDC_AUDIENCE: undefined,
      },
      () =>
        withTestServer(
          (app) => {
            app.use("/api/v1", createCiTokenRouter());
          },
          async (baseUrl) => {
            const res = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/exchange-oidc`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ idToken: "a.b.c" }),
            });
            assert.equal(res.status, 500);
          },
        ),
    );
  });
});
