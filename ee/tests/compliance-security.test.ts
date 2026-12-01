// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import express, { type Request } from "express";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  ALL_ENTERPRISE_FEATURES,
  createDhfAttestationRouter,
  createEnterpriseComplianceRouter,
  createEnterpriseLicenseRouter,
  extractRequestCountry,
  extractRequestRegion,
  generateLicenseKeyPair,
  signEnterpriseLicense,
  type GeoLocationLookupAdapter,
} from "../src/index.js";

async function withTestApp(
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

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void): Promise<void> | void {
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
    if (res && typeof (res as Promise<void>).then === "function") {
      return (res as Promise<void>).finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

describe("Enterprise Compliance & Security Hardening (B-6, B-8, H4)", () => {
  const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
  const nowSec = Math.floor(Date.now() / 1000);
  const fullLicenseToken = signEnterpriseLicense(
    {
      sub: "sec-test-org",
      org: "Security Test Org",
      tier: "appliance",
      seats: 25,
      features: [...ALL_ENTERPRISE_FEATURES],
      iat: nowSec - 10,
      exp: nowSec + 3600,
    },
    privateKeyPem,
  );

  it("B-6: requires authenticated admin/auditor user on POST /ee/compliance/attest", async () => {
    await withEnv(
      {
        NODE_ENV: "test",
        MSX_LICENSE_ENFORCE: "true",
        MSX_LICENSE_PUBLIC_KEY: publicKeyPem,
        MSX_LICENSE_KEY: fullLicenseToken,
      },
      () =>
        withTestApp(
          (app) => {
            app.use("/api/v1", createDhfAttestationRouter());
          },
          async (baseUrl) => {
            const digest = crypto.createHash("sha256").update("dhf-artifact-v1").digest("hex");
            const payload = JSON.stringify({
              workspaceId: "ws-dhf-1",
              standard: "FDA-21-CFR-Part-11",
              artifactSha256: digest,
            });

            // 1. Missing req.user -> 401
            const unauthRes = await fetch(`${baseUrl}/api/v1/ee/compliance/attest`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: payload,
            });
            assert.equal(unauthRes.status, 401);

            // 2. req.user missing id -> 401
            const missingIdRes = await fetch(`${baseUrl}/api/v1/ee/compliance/attest`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-test-user": JSON.stringify({ role: "admin" }),
              },
              body: payload,
            });
            assert.equal(missingIdRes.status, 401);

            // 3. Authenticated standard user -> 403
            const standardUserRes = await fetch(`${baseUrl}/api/v1/ee/compliance/attest`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-test-user": JSON.stringify({ id: 10, role: "user", accountType: "user" }),
              },
              body: payload,
            });
            assert.equal(standardUserRes.status, 403);

            // 4. Authenticated admin via role -> 201
            const adminRes = await fetch(`${baseUrl}/api/v1/ee/compliance/attest`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-test-user": JSON.stringify({ id: 11, role: "admin" }),
              },
              body: payload,
            });
            assert.equal(adminRes.status, 201);

            // 5. Authenticated auditor via accountType -> 201
            const auditorRes = await fetch(`${baseUrl}/api/v1/ee/compliance/attest`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-test-user": JSON.stringify({ id: 12, accountType: "auditor" }),
              },
              body: payload,
            });
            assert.equal(auditorRes.status, 201);
          },
        ),
    );
  });

  it("B-8: rejects spoofed cf-ray/cf-ipcountry/cf-region headers in production without explicit Cloudflare trust", async () => {
    await withEnv(
      {
        NODE_ENV: "production",
        TRUST_CLOUDFLARE_HEADERS: undefined,
        TRUST_GEO_HEADERS: undefined,
        MSX_INGRESS_MODE: undefined,
        CLOUDFLARE_TUNNEL_TOKEN: undefined,
      },
      () => {
        let lookupCalls = 0;
        const adapter: GeoLocationLookupAdapter = {
          extractIp: () => "198.51.100.55",
          lookupIp: () => {
            lookupCalls++;
            return { countryCode: "UA", regionCode: "43" };
          },
        };

        const spoofedReq = {
          headers: {
            "cf-ray": "fake-cf-ray-id",
            "cf-ipcountry": "US",
            "cf-region-code": "CA",
          },
        } as unknown as Request;

        const country = extractRequestCountry(spoofedReq, adapter);
        const region = extractRequestRegion(spoofedReq, adapter);

        assert.equal(country, "UA");
        assert.equal(region, "UA-43");
        assert.equal(lookupCalls, 2, "GeoIP lookup must not be skipped on untrusted spoofed Cloudflare headers");
      },
    );
  });

  it("B-8: trusts Cloudflare headers in production only when configured, and cf-ray alone does not skip IP lookup", async () => {
    await withEnv(
      {
        NODE_ENV: "production",
        TRUST_CLOUDFLARE_HEADERS: "true",
        TRUST_GEO_HEADERS: undefined,
        MSX_INGRESS_MODE: undefined,
        CLOUDFLARE_TUNNEL_TOKEN: undefined,
      },
      () => {
        let lookupCalls = 0;
        const adapter: GeoLocationLookupAdapter = {
          extractIp: () => "198.51.100.77",
          lookupIp: () => {
            lookupCalls++;
            return { countryCode: "DE", regionCode: "BE" };
          },
        };

        // cf-ray alone (without cf-ipcountry and without MSX_INGRESS_MODE=cloudflare) still invokes GeoIP lookup
        const rayOnlyReq = {
          headers: {
            "cf-ray": "8d94e1b8c9d0-DFW",
          },
        } as unknown as Request;
        assert.equal(extractRequestCountry(rayOnlyReq, adapter), "DE");
        assert.equal(extractRequestRegion(rayOnlyReq, adapter), "DE-BE");
        assert.equal(lookupCalls, 2);

        // When cf-ipcountry and cf-region-code are present with TRUST_CLOUDFLARE_HEADERS=true, they are honored
        const cfTrustedReq = {
          headers: {
            "cf-ipcountry": "CA",
            "cf-region-code": "ON",
          },
        } as unknown as Request;
        assert.equal(extractRequestCountry(cfTrustedReq, adapter), "CA");
        assert.equal(extractRequestRegion(cfTrustedReq, adapter), "CA-ON");
        assert.equal(lookupCalls, 2);
      },
    );
  });

  it("H4: protects /ee/license/status, /compliance/airgap, and /compliance/readiness with admin/auditor auth in production", async () => {
    const complianceCtx = {
      isFeatureFlagEnabled: () => false,
      hasAdminUser: () => true,
      isDatabaseOpen: () => true,
      isGeoIpReady: () => true,
      isGeoIpFallbackActive: () => false,
      getMailerDriver: () => "smtp",
      sanctionedCountriesCount: 24,
      sanctionedRegionsCount: 5,
    };

    await withEnv(
      {
        NODE_ENV: "production",
        MSX_LICENSE_ENFORCE: "true",
        MSX_LICENSE_PUBLIC_KEY: publicKeyPem,
        MSX_LICENSE_KEY: fullLicenseToken,
        JWT_SECRET: "strong-prod-jwt-secret",
        AIRGAP_ENFORCED: "true",
        ENTERPRISE_APPLIANCE: "true",
      },
      () =>
        withTestApp(
          (app) => {
            app.use("/api/v1", createEnterpriseLicenseRouter());
            app.use("/api/v1", createEnterpriseComplianceRouter(complianceCtx));
          },
          async (baseUrl) => {
            for (const endpoint of [
              "/api/v1/ee/license/status",
              "/api/v1/compliance/airgap",
              "/api/v1/compliance/readiness",
            ]) {
              const unauthRes = await fetch(`${baseUrl}${endpoint}`);
              assert.equal(unauthRes.status, 401, `Expected 401 unauthenticated for ${endpoint} in prod`);

              const userRes = await fetch(`${baseUrl}${endpoint}`, {
                headers: { "x-test-user": JSON.stringify({ id: 5, role: "user" }) },
              });
              assert.equal(userRes.status, 403, `Expected 403 for standard user on ${endpoint} in prod`);

              const adminRes = await fetch(`${baseUrl}${endpoint}`, {
                headers: { "x-test-user": JSON.stringify({ id: 1, role: "admin" }) },
              });
              assert.equal(adminRes.status, 200, `Expected 200 for admin on ${endpoint} in prod`);

              const auditorRes = await fetch(`${baseUrl}${endpoint}`, {
                headers: { "x-test-user": JSON.stringify({ id: 2, accountType: "auditor" }) },
              });
              assert.equal(auditorRes.status, 200, `Expected 200 for auditor on ${endpoint} in prod`);
            }
          },
        ),
    );
  });
});
