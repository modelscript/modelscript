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
import { fileURLToPath } from "node:url";
import {
  auditAirgapDeploymentManifests,
  runDockerZeroEgressSmokeTest,
} from "../../scripts/ops/verify-airgap-zero-egress.js";
import {
  ALL_ENTERPRISE_FEATURES,
  createAirgapSecurityHeadersMiddleware,
  createCiTokenRouter,
  createEnterpriseComplianceRouter,
  createGatekeeperRouter,
  generateLicenseKeyPair,
  signEnterpriseLicense,
  type AirgapSelfTestReport,
} from "../src/index.js";

function sha256Hex(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function createTempOfflineBundle(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-zero-egress-bundle-"));
  const entries: Array<{ path: string; sha256: string }> = [];

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf-8");
    entries.push({
      path: relPath,
      sha256: sha256Hex(content),
    });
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

describe("Zero-Egress Air-Gap Deployment Manifests & Runtime Harness", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

  it("audits real ee/deploy/docker-compose.yml and ee/deploy/kubernetes-appliance.yaml as passing", () => {
    const result = auditAirgapDeploymentManifests(repoRoot);
    assert.equal(
      result.ok,
      true,
      `Expected all manifest checks to pass, failed checks: ${JSON.stringify(result.checks.filter((c) => !c.passed))}`,
    );
    assert.ok(result.checks.length >= 12);
    assert.equal(
      result.checks.every((c) => c.passed),
      true,
    );

    const checkMap = new Map(result.checks.map((c) => [c.name, c]));
    assert.equal(checkMap.get("compose:internal-network")?.passed, true);
    assert.equal(checkMap.get("compose:airgap-enforced")?.passed, true);
    assert.equal(checkMap.get("compose:hpc-worker-profile")?.passed, true);
    assert.equal(checkMap.get("compose:read-only-rootfs")?.passed, true);
    assert.equal(checkMap.get("compose:cap-drop-all")?.passed, true);
    assert.equal(checkMap.get("compose:no-new-privileges")?.passed, true);
    assert.equal(checkMap.get("compose:offline-bundle-mount")?.passed, true);
    assert.equal(checkMap.get("k8s:hpc-worker-zero-egress-network-policy")?.passed, true);
    assert.equal(checkMap.get("k8s:run-as-non-root")?.passed, true);
    assert.equal(checkMap.get("k8s:read-only-root-filesystem")?.passed, true);
    assert.equal(checkMap.get("k8s:allow-privilege-escalation-false")?.passed, true);
    assert.equal(checkMap.get("k8s:automount-service-account-token-false")?.passed, true);
    assert.equal(checkMap.get("k8s:airgap-env-and-bundle-dir")?.passed, true);
  });

  it("fails manifest audit cleanly when deployment manifests lack zero-egress controls", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "msx-airgap-manifest-fail-"));
    try {
      fs.mkdirSync(path.join(tmpRoot, "ee", "deploy"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "ee", "deploy", "docker-compose.yml"),
        "services:\n  modelscript-appliance:\n    image: test\n",
        "utf-8",
      );
      fs.writeFileSync(
        path.join(tmpRoot, "ee", "deploy", "kubernetes-appliance.yaml"),
        "apiVersion: v1\nkind: Namespace\nmetadata:\n  name: test\n",
        "utf-8",
      );

      const result = auditAirgapDeploymentManifests(tmpRoot);
      assert.equal(result.ok, false);
      assert.ok(result.checks.some((c) => !c.passed));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("skips docker zero-egress smoke test cleanly when local image is absent", () => {
    const smoke = runDockerZeroEgressSmokeTest("modelscript-nonexistent-airgap-smoke:0.0.0-test");
    assert.equal(smoke.status, "skipped");
  });

  it("enforces air-gap security headers, CI token workflows, and fails closed on bundle tampering end-to-end", async () => {
    const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
    const nowSec = Math.floor(Date.now() / 1000);
    const licenseToken = signEnterpriseLicense(
      {
        sub: "utility-zero-egress-enclave",
        org: "Regulated Grid Utility",
        tier: "appliance",
        seats: 25,
        features: [...ALL_ENTERPRISE_FEATURES],
        iat: nowSec - 10,
        exp: nowSec + 3600,
      },
      privateKeyPem,
    );

    const bundleDir = createTempOfflineBundle({
      "stdlib/Modelica/package.mo": "package Modelica\n  constant Real pi = 3.14159;\nend Modelica;\n",
      "pdk/sky130/tech.json": '{"node":"130nm","foundry":"skywater"}\n',
      "artifacts/manifest-version.txt": "msx-airgap-bundle-v1\n",
    });

    const jwtSecret = "airgap-zero-egress-jwt-secret-0123456789abcdef";
    const ciTokenSecret = "airgap-zero-egress-ci-secret-fedcba9876543210";

    try {
      await withEnv(
        {
          NODE_ENV: "production",
          AIRGAP_ENFORCED: "true",
          ENTERPRISE_APPLIANCE: "true",
          TELEMETRY_ENABLED: "false",
          EXTERNAL_CDN_URL: undefined,
          FEDERATION_MODE: "disabled",
          MSX_FEDERATION_MODE: "disabled",
          MSX_AIRGAP_OFFLINE_BUNDLE_DIR: bundleDir,
          MSX_LICENSE_ENFORCE: "true",
          MSX_LICENSE_PUBLIC_KEY: publicKeyPem,
          MSX_LICENSE_KEY: licenseToken,
          JWT_SECRET: jwtSecret,
          MSX_CI_TOKEN_SECRET: ciTokenSecret,
        },
        () =>
          withTestServer(
            (app) => {
              app.use(createAirgapSecurityHeadersMiddleware());
              app.use(
                "/api/v1",
                createEnterpriseComplianceRouter({
                  isFeatureFlagEnabled: () => false,
                  hasAdminUser: () => true,
                  isDatabaseOpen: () => true,
                  isGeoIpReady: () => true,
                  isGeoIpFallbackActive: () => false,
                  getMailerDriver: () => "disabled",
                  sanctionedCountriesCount: 24,
                  sanctionedRegionsCount: 5,
                }),
              );
              app.use("/api/v1", createCiTokenRouter());
              app.use("/api/v1", createGatekeeperRouter());
            },
            async (baseUrl) => {
              // 1. Admin mints `airgap:verify` token
              const mintAirgapRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/mint`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-test-user": JSON.stringify({ id: 1, role: "admin" }),
                },
                body: JSON.stringify({
                  sub: "airgap-enclave-verifier",
                  orgId: "utility-grid-ops",
                  scopes: ["airgap:verify"],
                  ttlSeconds: 300,
                }),
              });
              assert.equal(mintAirgapRes.status, 201);
              const { token: airgapVerifyToken } = (await mintAirgapRes.json()) as { token: string };

              // 2. Admin mints `ci:gate` token
              const mintGateRes = await fetch(`${baseUrl}/api/v1/ee/ci-tokens/mint`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-test-user": JSON.stringify({ id: 1, role: "admin" }),
                },
                body: JSON.stringify({
                  sub: "airgap-grid-gatekeeper-ci",
                  orgId: "utility-grid-ops",
                  scopes: ["ci:gate"],
                  ttlSeconds: 300,
                }),
              });
              assert.equal(mintGateRes.status, 201);
              const { token: ciGateToken } = (await mintGateRes.json()) as { token: string };

              // 3. GET /api/v1/compliance/airgap/self-test with `airgap:verify` token -> 200 + strict headers
              const selfTestRes = await fetch(`${baseUrl}/api/v1/compliance/airgap/self-test`, {
                headers: {
                  Authorization: `Bearer ${airgapVerifyToken}`,
                },
              });
              assert.equal(selfTestRes.status, 200);
              assert.equal(selfTestRes.headers.get("x-airgap-enforced"), "true");
              assert.equal(selfTestRes.headers.get("x-ceii-compliance"), "FERC-18-CFR-388.113");
              const cspHeader = selfTestRes.headers.get("content-security-policy") ?? "";
              assert.match(cspHeader, /default-src 'self'/);
              assert.match(cspHeader, /object-src 'none'/);

              const selfTestBody = (await selfTestRes.json()) as AirgapSelfTestReport;
              assert.equal(selfTestBody.ok, true);
              assert.equal(selfTestBody.status, "pass");
              assert.equal(selfTestBody.bundleVerification.status, "pass");
              assert.equal(selfTestBody.bundleVerification.totalEntries, 3);
              assert.equal(selfTestBody.bundleVerification.verifiedCount, 3);
              assert.deepEqual(selfTestBody.bundleVerification.tamperedFiles, []);

              // 4. POST /api/v1/grid-gatekeeper/evaluate works end-to-end with `ci:gate` token inside air-gap mode
              const gateRes = await fetch(`${baseUrl}/api/v1/grid-gatekeeper/evaluate`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  Authorization: `Bearer ${ciGateToken}`,
                },
                body: JSON.stringify({
                  submissionId: "SUB-AIRGAP-001",
                  plantName: "ISOLATED_ENCLAVE_BESS_150MW",
                  hasRawPowerFlow: true,
                  hasDyrDynamics: true,
                  hasPscadModel: true,
                  staticDiagnosticCount: { errors: 0, warnings: 0 },
                  flatStartMaxDriftPercent: 0.01,
                  lowestStableScr: 1.25,
                  lvrtPass: true,
                  hvrtPass: true,
                  emtRmsNrmse: 0.015,
                }),
              });
              assert.equal(gateRes.status, 200);
              assert.equal(gateRes.headers.get("x-airgap-enforced"), "true");
              assert.equal(gateRes.headers.get("x-ceii-compliance"), "FERC-18-CFR-388.113");
              const gateBody = (await gateRes.json()) as { overallVerdict: string };
              assert.equal(gateBody.overallVerdict, "APPROVED");

              // 5. Tamper with one file in the offline bundle -> immediate 503 fail-closed
              fs.writeFileSync(
                path.join(bundleDir, "pdk/sky130/tech.json"),
                '{"node":"130nm","foundry":"tampered"}\n',
                "utf-8",
              );

              const tamperedRes = await fetch(`${baseUrl}/api/v1/compliance/airgap/self-test`, {
                headers: {
                  Authorization: `Bearer ${airgapVerifyToken}`,
                },
              });
              assert.equal(tamperedRes.status, 503);
              assert.equal(tamperedRes.headers.get("x-airgap-enforced"), "true");
              const tamperedBody = (await tamperedRes.json()) as AirgapSelfTestReport;
              assert.equal(tamperedBody.ok, false);
              assert.equal(tamperedBody.status, "fail");
              assert.equal(tamperedBody.checks.bundleIntegrity.ok, false);
              assert.equal(tamperedBody.bundleVerification.tamperedFiles.length, 1);
              assert.deepEqual(tamperedBody.bundleVerification.tamperedFiles, ["pdk/sky130/tech.json"]);
            },
          ),
      );
    } finally {
      fs.rmSync(bundleDir, { recursive: true, force: true });
    }
  });
});
