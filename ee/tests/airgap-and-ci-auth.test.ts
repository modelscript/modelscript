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
import {
  createCiWorkloadAuthMiddleware,
  mintCiServiceToken,
  validateCiOidcClaims,
  verifyCiServiceToken,
  type CiServiceTokenClaims,
} from "../src/auth/ci-workload-auth.js";
import { createEnterpriseComplianceRouter, verifyAirgapRuntimePosture } from "../src/compliance/airgap.js";
import { ALL_ENTERPRISE_FEATURES, generateLicenseKeyPair, signEnterpriseLicense } from "../src/license/verifier.js";

function sha256Hex(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function createTempBundle(files: Record<string, string>, manifestOverrides?: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-airgap-bundle-"));
  const entries: Array<{ path: string; sha256: string }> = [];

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf-8");
    entries.push({
      path: relPath,
      sha256: manifestOverrides?.[relPath] ?? sha256Hex(content),
    });
  }

  if (manifestOverrides) {
    for (const [relPath, digest] of Object.entries(manifestOverrides)) {
      if (!(relPath in files)) {
        entries.push({ path: relPath, sha256: digest });
      }
    }
  }

  fs.writeFileSync(path.join(dir, "bundle-manifest.json"), JSON.stringify({ entries }, null, 2), "utf-8");
  return dir;
}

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

describe("Air-Gapped Runtime Posture Self-Test", () => {
  it("passes with valid offline bundle-manifest.json and enforced air-gap env", () => {
    const bundleDir = createTempBundle({
      "stdlib/Modelica/package.mo": "package Modelica end Modelica;\n",
      "pdk/sky130/tech.json": '{"node":"130nm"}\n',
    });

    try {
      const report = verifyAirgapRuntimePosture({
        bundleDir,
        isFederationEnabled: false,
        env: {
          NODE_ENV: "test",
          AIRGAP_ENFORCED: "true",
          ENTERPRISE_APPLIANCE: "true",
          TELEMETRY_ENABLED: "false",
          FEDERATION_MODE: "disabled",
        },
      });

      assert.equal(report.ok, true);
      assert.equal(report.status, "pass");
      assert.equal(report.checks.airgapEnforced.ok, true);
      assert.equal(report.checks.telemetryDisabled.ok, true);
      assert.equal(report.checks.externalCdnDisabled.ok, true);
      assert.equal(report.checks.federationDisabled.ok, true);
      assert.equal(report.checks.bundleIntegrity.ok, true);
      assert.equal(report.bundleVerification.status, "pass");
      assert.equal(report.bundleVerification.totalEntries, 2);
      assert.equal(report.bundleVerification.verifiedCount, 2);
      assert.deepEqual(report.bundleVerification.missingFiles, []);
      assert.deepEqual(report.bundleVerification.tamperedFiles, []);
    } finally {
      fs.rmSync(bundleDir, { recursive: true, force: true });
    }
  });

  it("fails when a file listed in bundle-manifest.json is missing", () => {
    const bundleDir = createTempBundle(
      { "stdlib/Modelica/package.mo": "package Modelica end Modelica;\n" },
      { "pdk/missing-pdk.lib": sha256Hex("missing-content") },
    );

    try {
      const report = verifyAirgapRuntimePosture({
        bundleDir,
        env: {
          NODE_ENV: "test",
          AIRGAP_ENFORCED: "true",
        },
      });

      assert.equal(report.ok, false);
      assert.equal(report.status, "fail");
      assert.equal(report.bundleVerification.status, "fail");
      assert.deepEqual(report.bundleVerification.missingFiles, ["pdk/missing-pdk.lib"]);
      assert.deepEqual(report.bundleVerification.tamperedFiles, []);
      assert.equal(report.bundleVerification.verifiedCount, 1);
    } finally {
      fs.rmSync(bundleDir, { recursive: true, force: true });
    }
  });

  it("fails when a file in the offline bundle has a tampered SHA-256", () => {
    const bundleDir = createTempBundle({
      "stdlib/Modelica/package.mo": "package Modelica end Modelica;\n",
      "pdk/sky130/tech.json": '{"node":"130nm"}\n',
    });

    try {
      fs.writeFileSync(path.join(bundleDir, "pdk/sky130/tech.json"), '{"node":"tampered"}\n', "utf-8");

      const report = verifyAirgapRuntimePosture({
        bundleDir,
        env: {
          NODE_ENV: "test",
          AIRGAP_ENFORCED: "true",
        },
      });

      assert.equal(report.ok, false);
      assert.equal(report.status, "fail");
      assert.equal(report.checks.bundleIntegrity.ok, false);
      assert.deepEqual(report.bundleVerification.tamperedFiles, ["pdk/sky130/tech.json"]);
      assert.equal(report.bundleVerification.mismatches.length, 1);
      assert.equal(report.bundleVerification.mismatches[0]?.path, "pdk/sky130/tech.json");
    } finally {
      fs.rmSync(bundleDir, { recursive: true, force: true });
    }
  });

  it("fails when telemetry, external CDN, or federation is enabled", () => {
    const report = verifyAirgapRuntimePosture({
      isFederationEnabled: true,
      env: {
        NODE_ENV: "test",
        AIRGAP_ENFORCED: "true",
        TELEMETRY_ENABLED: "true",
        EXTERNAL_CDN_URL: "https://cdn.example.com",
      },
    });

    assert.equal(report.ok, false);
    assert.equal(report.status, "fail");
    assert.equal(report.checks.telemetryDisabled.ok, false);
    assert.equal(report.checks.externalCdnDisabled.ok, false);
    assert.equal(report.checks.federationDisabled.ok, false);
  });

  it("exposes GET /compliance/airgap/self-test guarded by license and admin/auditor auth", async () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const nowSec = Math.floor(Date.now() / 1000);
    const licenseToken = signEnterpriseLicense(
      {
        sub: "utility-airgap",
        org: "Utility Airgap Co",
        tier: "appliance",
        seats: 10,
        features: [...ALL_ENTERPRISE_FEATURES],
        iat: nowSec - 10,
        exp: nowSec + 3600,
      },
      privateKeyPem,
    );

    const bundleDir = createTempBundle({ "stdlib/msl.mo": "model M end M;\n" });
    try {
      await withEnv(
        {
          NODE_ENV: "production",
          MSX_LICENSE_ENFORCE: "true",
          MSX_LICENSE_PUBLIC_KEY: publicKeyPem,
          MSX_LICENSE_KEY: licenseToken,
          AIRGAP_ENFORCED: "true",
          ENTERPRISE_APPLIANCE: "true",
          TELEMETRY_ENABLED: "false",
          EXTERNAL_CDN_URL: undefined,
          MSX_AIRGAP_OFFLINE_BUNDLE_DIR: bundleDir,
        },
        () =>
          withTestServer(
            (app) => {
              app.use(
                "/api/v1",
                createEnterpriseComplianceRouter({
                  isFeatureFlagEnabled: () => false,
                  hasAdminUser: () => true,
                  isDatabaseOpen: () => true,
                  isGeoIpReady: () => true,
                  getMailerDriver: () => "disabled",
                  sanctionedCountriesCount: 24,
                  sanctionedRegionsCount: 5,
                }),
              );
            },
            async (baseUrl) => {
              const unauth = await fetch(`${baseUrl}/api/v1/compliance/airgap/self-test`);
              assert.equal(unauth.status, 401);

              const auditorRes = await fetch(`${baseUrl}/api/v1/compliance/airgap/self-test`, {
                headers: { "x-test-user": JSON.stringify({ id: 7, accountType: "auditor" }) },
              });
              assert.equal(auditorRes.status, 200);
              const body = (await auditorRes.json()) as { ok: boolean; status: string; licenseMode: string };
              assert.equal(body.ok, true);
              assert.equal(body.status, "pass");
              assert.equal(body.licenseMode, "licensed");
            },
          ),
      );
    } finally {
      fs.rmSync(bundleDir, { recursive: true, force: true });
    }
  });
});

describe("CI Service Token Minting & Verification", () => {
  const secret = "airgapped-ci-hmac-secret-0123456789";

  it("mints and verifies a valid scoped CI service token", () => {
    const token = mintCiServiceToken(
      {
        sub: "gitlab-runner-01",
        orgId: "grid-ops",
        scopes: ["ci:gate", "hpc:sweep:submit"],
        repoAllowlist: ["grid-ops/substation-models", "grid-ops/pdk-*"],
        ttlSeconds: 600,
      },
      secret,
    );

    const res = verifyCiServiceToken(token, secret, "ci:gate", "grid-ops/substation-models");
    assert.equal(res.valid, true);
    if (res.valid) {
      assert.equal(res.claims.sub, "gitlab-runner-01");
      assert.equal(res.claims.orgId, "grid-ops");
      assert.deepEqual(res.claims.scopes, ["ci:gate", "hpc:sweep:submit"]);
    }
  });

  it("rejects an expired CI service token", () => {
    const token = mintCiServiceToken(
      {
        sub: "runner-expired",
        scopes: ["ci:gate"],
        ttlSeconds: -10,
      },
      secret,
    );

    const res = verifyCiServiceToken(token, secret, "ci:gate");
    assert.equal(res.valid, false);
    if (!res.valid) {
      assert.match(res.reason, /expired/i);
    }
  });

  it("rejects a CI service token missing the required scope", () => {
    const token = mintCiServiceToken(
      {
        sub: "runner-readonly",
        scopes: ["dossier:read"],
      },
      secret,
    );

    const res = verifyCiServiceToken(token, secret, "hpc:sweep:submit");
    assert.equal(res.valid, false);
    if (!res.valid) {
      assert.match(res.reason, /hpc:sweep:submit/);
    }
  });

  it("rejects a CI service token when repoAllowlist does not match", () => {
    const token = mintCiServiceToken(
      {
        sub: "runner-repo-scoped",
        scopes: ["ci:gate"],
        repoAllowlist: ["utility/approved-repo"],
      },
      secret,
    );

    const res = verifyCiServiceToken(token, secret, "ci:gate", "utility/other-repo");
    assert.equal(res.valid, false);
    if (!res.valid) {
      assert.match(res.reason, /repoAllowlist/i);
    }
  });

  it("rejects a CI service token with a tampered signature or wrong secret", () => {
    const token = mintCiServiceToken(
      {
        sub: "runner-integrity",
        scopes: ["airgap:verify"],
      },
      secret,
    );

    const dotIdx = token.lastIndexOf(".");
    const tamperedSig = `${token.slice(0, dotIdx + 1)}AAAA${token.slice(dotIdx + 5)}`;
    const tamperedRes = verifyCiServiceToken(tamperedSig, secret, "airgap:verify");
    assert.equal(tamperedRes.valid, false);

    const wrongSecretRes = verifyCiServiceToken(token, "wrong-secret");
    assert.equal(wrongSecretRes.valid, false);
  });
});

describe("CI OIDC Workload Identity Claim Validation", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const policy = {
    allowedIssuers: ["https://gitlab.internal.utility.com", "https://token.actions.githubusercontent.com"],
    audience: "https://modelscript.internal.utility.com",
    allowedRepositories: ["grid-eng/transmission-models", "grid-eng/*"],
    protectedBranchesOnly: true,
    nowSeconds: nowSec,
  };

  it("accepts valid air-gapped GitLab CI OIDC claims on a protected branch", () => {
    const res = validateCiOidcClaims(
      {
        iss: "https://gitlab.internal.utility.com/",
        aud: "https://modelscript.internal.utility.com",
        sub: "project_path:grid-eng/transmission-models:ref_type:branch:ref:main",
        project_path: "grid-eng/transmission-models",
        ref: "main",
        ref_protected: "true",
        iat: nowSec - 30,
        exp: nowSec + 300,
      },
      policy,
    );

    assert.equal(res.valid, true);
    if (res.valid) {
      assert.equal(res.claims.repository, "grid-eng/transmission-models");
      assert.equal(res.claims.refProtected, true);
    }
  });

  it("accepts valid GitHub Actions OIDC claims on a protected branch", () => {
    const res = validateCiOidcClaims(
      {
        iss: "https://token.actions.githubusercontent.com",
        aud: ["https://modelscript.internal.utility.com"],
        sub: "repo:grid-eng/substation-digital-twin:ref:refs/heads/main",
        repository: "grid-eng/substation-digital-twin",
        ref: "refs/heads/main",
        ref_protected: true,
        nbf: nowSec - 10,
        exp: nowSec + 300,
      },
      policy,
    );

    assert.equal(res.valid, true);
    if (res.valid) {
      assert.equal(res.claims.repository, "grid-eng/substation-digital-twin");
    }
  });

  it("rejects untrusted OIDC issuer", () => {
    const res = validateCiOidcClaims(
      {
        iss: "https://evil-idp.example.com",
        aud: "https://modelscript.internal.utility.com",
        repository: "grid-eng/transmission-models",
        ref: "refs/heads/main",
        ref_protected: "true",
        exp: nowSec + 300,
      },
      policy,
    );

    assert.equal(res.valid, false);
    if (!res.valid) {
      assert.match(res.reason, /issuer/i);
    }
  });

  it("rejects OIDC audience mismatch", () => {
    const res = validateCiOidcClaims(
      {
        iss: "https://token.actions.githubusercontent.com",
        aud: "https://other-service.internal",
        repository: "grid-eng/transmission-models",
        ref: "refs/heads/main",
        ref_protected: "true",
        exp: nowSec + 300,
      },
      policy,
    );

    assert.equal(res.valid, false);
    if (!res.valid) {
      assert.match(res.reason, /audience/i);
    }
  });

  it("rejects non-protected branches when protectedBranchesOnly is true", () => {
    const explicitFalse = validateCiOidcClaims(
      {
        iss: "https://gitlab.internal.utility.com",
        aud: "https://modelscript.internal.utility.com",
        project_path: "grid-eng/transmission-models",
        ref: "feature/unreviewed-change",
        ref_protected: "false",
        exp: nowSec + 300,
      },
      policy,
    );
    assert.equal(explicitFalse.valid, false);

    const implicitFeature = validateCiOidcClaims(
      {
        iss: "https://token.actions.githubusercontent.com",
        aud: "https://modelscript.internal.utility.com",
        repository: "grid-eng/transmission-models",
        ref: "refs/heads/feature/pr-123",
        exp: nowSec + 300,
      },
      policy,
    );
    assert.equal(implicitFeature.valid, false);
  });
});

describe("Express CI Workload Auth Middleware", () => {
  const secret = "ci-middleware-test-secret-key";

  it("authenticates Authorization Bearer and X-MSX-CI-Token headers and enforces scopes", async () => {
    const validToken = mintCiServiceToken(
      {
        sub: "ci-gate-bot",
        scopes: ["ci:gate"],
        repoAllowlist: ["utility/grid-model"],
      },
      secret,
    );
    const wrongScopeToken = mintCiServiceToken(
      {
        sub: "ci-dossier-bot",
        scopes: ["dossier:read"],
      },
      secret,
    );

    await withTestServer(
      (app) => {
        app.post(
          "/ci/gate",
          createCiWorkloadAuthMiddleware({
            getSecret: () => secret,
            requiredScope: "ci:gate",
          }),
          (req, res) => {
            const workload = (req as Request & { ciWorkload?: CiServiceTokenClaims }).ciWorkload;
            res.json({ ok: true, sub: workload?.sub ?? null });
          },
        );
      },
      async (baseUrl) => {
        // 1. Missing token -> 401
        const missingRes = await fetch(`${baseUrl}/ci/gate`, { method: "POST" });
        assert.equal(missingRes.status, 401);

        // 2. Wrong scope -> 403
        const wrongScopeRes = await fetch(`${baseUrl}/ci/gate`, {
          method: "POST",
          headers: { Authorization: `Bearer ${wrongScopeToken}` },
        });
        assert.equal(wrongScopeRes.status, 403);

        // 3. Repo mismatch -> 403
        const wrongRepoRes = await fetch(`${baseUrl}/ci/gate`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${validToken}`,
            "X-MSX-CI-Repo": "utility/unauthorized-repo",
          },
        });
        assert.equal(wrongRepoRes.status, 403);

        // 4. Valid Authorization: Bearer + matching repo -> 200
        const bearerRes = await fetch(`${baseUrl}/ci/gate`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${validToken}`,
            "X-MSX-CI-Repo": "utility/grid-model",
          },
        });
        assert.equal(bearerRes.status, 200);
        const bearerBody = (await bearerRes.json()) as { ok: boolean; sub: string };
        assert.equal(bearerBody.ok, true);
        assert.equal(bearerBody.sub, "ci-gate-bot");

        // 5. Valid X-MSX-CI-Token + matching repo -> 200
        const headerRes = await fetch(`${baseUrl}/ci/gate`, {
          method: "POST",
          headers: {
            "X-MSX-CI-Token": validToken,
            "X-MSX-CI-Repo": "utility/grid-model",
          },
        });
        assert.equal(headerRes.status, 200);
        const headerBody = (await headerRes.json()) as { ok: boolean; sub: string };
        assert.equal(headerBody.ok, true);
        assert.equal(headerBody.sub, "ci-gate-bot");
      },
    );
  });
});
